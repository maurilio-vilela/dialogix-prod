import * as Sentry from "@sentry/node";
import axios from "axios";
import Jimp from "jimp";
import { WAMessage, WAUrlInfo, WASocket, getUrlInfo } from "whaileys";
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

// O link-preview-js (usado por dentro do getUrlInfo) recusa seguir
// redirecionamento por padrão (fica esperando "error"), e isso não dá pra
// configurar pela API pública do whaileys — então links curtos que
// redirecionam (Google Maps "maps.app.goo.gl", encurtadores em geral)
// quebram sem isso. Resolve o destino final antes de gerar o preview.
const resolverUrlFinal = async (url: string): Promise<string> => {
  try {
    const resp = await axios.get(url, {
      maxRedirects: 10,
      timeout: 5000,
      validateStatus: () => true,
      responseType: "stream"
    });
    resp.data.destroy();
    return (resp.request?.res?.responseUrl as string) || url;
  } catch {
    return url;
  }
};

// Gera o linkPreview de um jeito resiliente às limitações do whaileys:
// 1) tenta o caminho de alta qualidade (uploadImage): sobe a imagem do OG
//    pro servidor de mídia do WhatsApp — necessário pro card aparecer
//    grande (330x173) em vez do card pequeno (~90x90). Esse caminho quebra
//    (TypeError) quando a página não tem og:image (ex.: algumas páginas do
//    YouTube), então cai pro modo simples nesse caso.
// 2) o whaileys nunca preenche jpegThumbnail nem width/height no caminho de
//    alta qualidade — gera os dois localmente com Jimp quando faltam.
// 3) getUrlInfo é chamado com a URL final resolvida (pode ser diferente da
//    URL original por causa do redirect), mas "matched-text" é sempre
//    forçado de volta pra URL como ela aparece no texto da mensagem — é
//    esse campo que vira extendedTextMessage.matchedText, e o WhatsApp só
//    desenha o card quando ele bate com o texto exibido.
const gerarLinkPreview = async (
  wbot: WASocket,
  urlOriginal: string,
  number: string
): Promise<WAUrlInfo | undefined> => {
  const urlFinal = await resolverUrlFinal(urlOriginal);

  const enriquecerThumbnail = async (preview: WAUrlInfo): Promise<void> => {
    if (!preview.originalThumbnailUrl) return;
    if (preview.jpegThumbnail && (preview.highQualityThumbnail as any)?.width) return;
    try {
      const img = await Jimp.read(preview.originalThumbnailUrl);
      if (!preview.jpegThumbnail) {
        preview.jpegThumbnail = await img
          .clone()
          .quality(50)
          .resize(400, Jimp.AUTO)
          .getBufferAsync(Jimp.MIME_JPEG);
      }
      if (preview.highQualityThumbnail && !(preview.highQualityThumbnail as any).width) {
        (preview.highQualityThumbnail as any).width = img.getWidth();
        (preview.highQualityThumbnail as any).height = img.getHeight();
      }
    } catch (err) {
      logger.debug(err, `Falha ao gerar thumbnail local pra ${number}`);
    }
  };

  try {
    const preview = await getUrlInfo(urlFinal, {
      thumbnailWidth: 400,
      timeoutMs: 8000,
      uploadImage: wbot.waUploadToServer
    });
    if (preview) {
      preview["matched-text"] = urlOriginal;
      await enriquecerThumbnail(preview);
      return preview;
    }
  } catch (err) {
    logger.warn(err, `Falha ao gerar link preview HQ pra ${number}, tentando modo simples`);
  }

  try {
    const preview = await getUrlInfo(urlFinal, { thumbnailWidth: 400, timeoutMs: 8000 });
    if (preview) preview["matched-text"] = urlOriginal;
    return preview;
  } catch (err) {
    logger.warn(err, `Falha ao gerar link preview pra ${number}`);
    return undefined;
  }
};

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

    const urlMatch = textToSend.match(/https?:\/\/\S+/);
    const linkPreview = urlMatch
      ? await gerarLinkPreview(wbot, urlMatch[0], number)
      : undefined;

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