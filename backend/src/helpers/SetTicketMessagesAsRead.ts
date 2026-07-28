import * as Sentry from "@sentry/node";
import { proto, WASocket } from "whaileys";
import { getIO } from "../libs/socket";
import Message from "../models/Message";
import Ticket from "../models/Ticket";
import { logger } from "../utils/logger";
import GetTicketWbot from "./GetTicketWbot";

const SetTicketMessagesAsRead = async (ticket: Ticket): Promise<void> => {
  // 1. Zera imediatamente o contador de mensagens não lidas no banco de dados do ticket
  await ticket.update({ unreadMessages: 0 });

  try {
    const wbot = await GetTicketWbot(ticket);

    // 2. Busca as mensagens que ainda constam como não lidas
    const getJsonMessage = await Message.findAll({
      where: {
        ticketId: ticket.id,
        fromMe: false,
        read: false
      },
      order: [["createdAt", "DESC"]]
    });

    if (getJsonMessage.length > 0) {
      // 3. Pega a mensagem mais recente e extrai os dados nativos salvos no JSON
      const lastMessage: proto.IWebMessageInfo = JSON.parse(
        JSON.stringify(getJsonMessage[0].dataJson)
      );

      // 4. O Melhor dos Dois Mundos: Usa a chave limpa da mensagem para avisar a Meta
      // O método readMessages não exige timestamp e nunca dá crash de "Missing timestamp"
      if (lastMessage.key && lastMessage.key.fromMe === false) {
        await (wbot as WASocket).readMessages([lastMessage.key]);
      }
    }

    // 5. Marca todas as mensagens atreladas a este ticket como lidas no banco
    await Message.update(
      { read: true },
      {
        where: {
          ticketId: ticket.id,
          read: false
        }
      }
    );
  } catch (err) {
    logger.warn(
      `Não foi possível marcar a mensagem como lida no WhatsApp. Sessão desconectada? Erro: ${err}`
    );
    Sentry.captureException(err);
  }

  // 6. Atualização em Tempo Real (Socket.IO)
  const io = getIO();
  
  // Limpa o alerta na sala principal da empresa
  io.to(`company-${ticket.companyId}-mainchannel`).emit(`company-${ticket.companyId}-ticket`, {
    action: "updateUnread",
    ticketId: ticket.id
  });

  // Gatilhos de segurança: garante que o emoji/badge suma em outras abas ou notificações
  io.to(ticket.status)
    .to("notification")
    .to(ticket.id.toString())
    .emit(`company-${ticket.companyId}-ticket`, {
      action: "updateUnread",
      ticketId: ticket.id
    });
};

export default SetTicketMessagesAsRead;