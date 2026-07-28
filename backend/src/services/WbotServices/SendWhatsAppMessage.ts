import * as Sentry from "@sentry/node";
import { WAMessage, getUrlInfo } from "whaileys";
import AppError from "../../errors/AppError";
import GetTicketWbot from "../../helpers/GetTicketWbot";
import Message from "../../models/Message";
import Ticket from "../../models/Ticket";
import { logger } from "../../utils/logger";
import formatBody from "../../helpers/Mustache";
import Queue from "bull";
import { map_msg } from "../../utils/global";

interface Request {
  body: string;
  ticket: Ticket;
  quotedMsg?: Message;
  isForwarded?: boolean;
}

const SendWhatsAppMessage = async ({
  body,
  ticket,
  quotedMsg,
  isForwarded = false
}: Request): Promise<WAMessage> => {
  let options = {};
  const wbot = await GetTicketWbot(ticket);
  const number = `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`;

  // =================================================================
  // VERIFICAÇÃO NATIVA: Apenas para contatos individuais.
  // =================================================================
  if (!ticket.isGroup) {
    try {
      const jidInfo = await wbot.onWhatsApp(number);
      if (jidInfo?.length && (jidInfo[0] as any).lid) {
        await wbot.assertSessions([number], true);
      }
    } catch (err) {
      logger.error(err, `Falha ao verificar sessão para ${number}.`);
    }
  }

  // =================================================================
  // CORREÇÃO DO CRASH: Impede o TypeError do 'extendedTextMessage'
  // =================================================================
  if (quotedMsg) {
    const chatMessages = await Message.findOne({
      where: { id: quotedMsg.id }
    });

    if (chatMessages) {
      const msgFound = JSON.parse(chatMessages.dataJson);
      options = {
        quoted: {
          key: msgFound.key,
          message: msgFound.message // Repassa o objeto raiz perfeitamente
        }
      };
    }
  }

  const connection = process.env.REDIS_URI || "";
  const sendScheduledMessagesWbot = new Queue("SendWbotMessages", connection);

  const messageData = {
    wbotId: wbot.id,
    number: number,
    text: formatBody(body, ticket.contact),
    options: { ...options }
  };

  // =================================================================
  // PREVENÇÃO DE CONDIÇÃO DE CORRIDA: Redis apenas para 1-a-1
  // =================================================================
  if (!ticket.isGroup) {
    sendScheduledMessagesWbot.add("SendMessageWbot", { messageData }, { delay: 500 }).catch(e => logger.error(e));
  }

  try {
    map_msg.set(ticket.contact.number, { lastSystemMsg: body });
    
    // Atualiza metadados do grupo silenciosamente antes do envio
    if (ticket.isGroup) {
      await wbot.groupMetadata(number).catch(() => {});
    }

    const textToSend = formatBody(body, ticket.contact);

    // Sem isso, mensagem com link (ex.: encurtador orcamento.mundodasdunas.com.br)
    // sai sem preview — diferente do WhatsApp Web manual, o envio programático
    // via Baileys/whaileys não busca as OG tags sozinho. getUrlInfo acha a
    // primeira URL no texto e busca o preview; retorna undefined se não achar
    // URL nenhuma ou se a busca falhar (timeout padrão de 3s), então é seguro
    // chamar em toda mensagem, com ou sem link.
    const linkPreview = await getUrlInfo(textToSend).catch(err => {
      logger.warn(err, `Falha ao gerar link preview pra ${number}`);
      return undefined;
    });

    // O Envio Limpo: Sem destruir a chave de segurança.
    const sentMessage = await wbot.sendMessage(number, {
      text: textToSend,
      linkPreview,
      contextInfo: { forwardingScore: isForwarded ? 2 : 0, isForwarded: isForwarded ? true : false }
    }, { ...options });
    
    await ticket.update({ lastMessage: formatBody(body, ticket.contact) });
    return sentMessage as WAMessage;

  } catch (err) {
    Sentry.captureException(err);
    logger.error(err, `Erro fatal no envio para ${number}`);
    throw new AppError("ERR_SENDING_WAPP_MSG");
  }
};

export default SendWhatsAppMessage;