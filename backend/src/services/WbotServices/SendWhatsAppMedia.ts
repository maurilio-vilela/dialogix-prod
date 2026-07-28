import { AnyMessageContent } from "whaileys";
import * as Sentry from "@sentry/node";
import fs from "fs";
import { exec } from "child_process";
import path from "path";
import ffmpeg from "fluent-ffmpeg";
import AppError from "../../errors/AppError";
import GetTicketWbot from "../../helpers/GetTicketWbot";
import Ticket from "../../models/Ticket";
import mime from "mime-types";

import ffmpegPath from "@ffmpeg-installer/ffmpeg";
import formatBody from "../../helpers/Mustache";
import { logger } from "../../utils/logger";

interface Request {
  media: Express.Multer.File;
  ticket: Ticket;
  companyId?: number;
  body?: string;
  isForwarded?: boolean;
}

ffmpeg.setFfmpegPath(ffmpegPath.path);

const publicFolder = path.resolve(__dirname, "..", "..", "..", "public");

const processAudio = async (audio: string, companyId: string): Promise<string> => {
  const outputAudio = `${publicFolder}/company${companyId}/${new Date().getTime()}.ogg`;
  return new Promise((resolve, reject) => {
    exec(
      `${ffmpegPath.path} -i ${audio} -vn -c:a libopus -b:a 128k ${outputAudio} -y`,
      (error, _stdout, _stderr) => {
        if (error) reject(error);
        fs.unlinkSync(audio);
        resolve(outputAudio);
      }
    );
  });
};

const processAudioFile = async (audio: string, companyId: string): Promise<string> => {
  const outputAudio = `${publicFolder}/company${companyId}/${new Date().getTime()}.mp3`;
  return new Promise((resolve, reject) => {
    exec(
      `${ffmpegPath.path} -i ${audio} -vn -ar 44100 -ac 2 -b:a 192k ${outputAudio}`,
      (error, _stdout, _stderr) => {
        if (error) reject(error);
        fs.unlinkSync(audio);
        resolve(outputAudio);
      }
    );
  });
};

export const getMessageOptions = async (
  fileName: string,
  pathMedia: string,
  companyId?: string,
  body: string = " "
): Promise<any> => {
  const mimeType = mime.lookup(pathMedia);
  const typeMessage = mimeType.split("/")[0];

  try {
    if (!mimeType) {
      throw new Error("Invalid mimetype");
    }
    let options: AnyMessageContent;

    if (typeMessage === "video") {
      options = {
        video: fs.readFileSync(pathMedia),
        caption: body ? body : null,
        fileName: fileName
      } as any;
    } else if (typeMessage === "audio") {
      if (mimeType === "audio/ogg") {
        options = {
          audio: fs.readFileSync(pathMedia),
          mimetype: "audio/ogg; codecs=opus",
          ptt: true,
        };
      } else {
        const convert = await processAudio(pathMedia, companyId || "");
        options = {
          audio: fs.readFileSync(convert),
          mimetype: "audio/ogg; codecs=opus",
          ptt: true
        };
      }
    } else if (typeMessage === "document" || fileName.endsWith('.psd')) {
      options = {
        document: fs.readFileSync(pathMedia),
        caption: body ? body : null,
        fileName: fileName,
        mimetype: mimeType
      };
    } else if (typeMessage === "application") {
      options = {
        document: fs.readFileSync(pathMedia),
        caption: body ? body : null,
        fileName: fileName,
        mimetype: mimeType
      };
    } else {
      options = {
        image: fs.readFileSync(pathMedia),
        caption: body ? body : null,
      };
    }

    return options;
  } catch (e) {
    Sentry.captureException(e);
    console.log(e);
    return null;
  }
};

const SendWhatsAppMedia = async ({
  media,
  ticket,
  body,
  isForwarded = false
}: Request): Promise<any> => {
  try {
    const wbot = await GetTicketWbot(ticket);
    const number = `${ticket.contact.number}@${ticket.isGroup ? "g.us" : "s.whatsapp.net"}`;

    // =================================================================
    // CORREÇÃO: PROACTIVE-HEALING APENAS PARA CHATS INDIVIDUAIS
    // Evita queda de conexão (Rate Limit) e travamento em Grupos
    // =================================================================
    if (!ticket.isGroup) {
      try {
        const jidInfo = await wbot.onWhatsApp(number);
        if (jidInfo?.length && (jidInfo[0] as any).lid) {
          logger.warn(`[Proactive-Healing] Contato LID detectado (${number}). Forçando verificação de sessão antes de enviar mídia.`);
          
          await wbot.assertSessions([number], true);
          
          // Delay de 1 segundo para garantir que a sessão seja salva no disco
          await new Promise(r => setTimeout(r, 1000));

          logger.warn(`[Proactive-Healing] Verificação de sessão concluída para ${number}.`);
        }
      } catch (err) {
        logger.error(err, `[Proactive-Healing] Falha ao verificar sessão para ${number}. A mídia pode falhar.`);
      }
    }
    // =================================================================

    const companyId = ticket.companyId.toString();

    const pathMedia = media.path;
    const mimeType = media.mimetype;
    const typeMessage = mimeType.split("/")[0];
    const fileName = media.originalname.replace('/', '-');
    let options: AnyMessageContent;
    const bodyMessage = formatBody(body || "", ticket.contact);

    const videoMimeTypes = [
      'video/mp4',
      'video/3gpp',
      'video/quicktime',
      'video/x-msvideo',
      'video/x-ms-wmv',
      'video/x-matroska',
      'video/webm',
      'video/ogg'
    ];

    const documentExtensions = ['.psd', '.ai', '.eps', '.indd', '.xd', '.sketch'];
    const shouldBeDocument = documentExtensions.some(ext => fileName.toLowerCase().endsWith(ext));

    if (shouldBeDocument) {
      options = {
        document: fs.readFileSync(pathMedia),
        caption: bodyMessage,
        fileName: fileName,
        mimetype: mimeType
      };
    } else if (typeMessage === "video" || videoMimeTypes.includes(mimeType)) {
      options = {
        video: fs.readFileSync(pathMedia),
        caption: bodyMessage,
        fileName: fileName,
        mimetype: mimeType
      };
    } else if (typeMessage === "audio") {
      if (mimeType === "audio/ogg") {
        options = {
          audio: fs.readFileSync(pathMedia),
          mimetype: "audio/ogg; codecs=opus",
          ptt: true,
        };
      } else {
        const convert = await processAudio(pathMedia, companyId);
        options = {
          audio: fs.readFileSync(convert),
          mimetype: "audio/ogg; codecs=opus",
          ptt: true
        };
      }
    } else if (typeMessage === "document" || mimeType === "application/pdf") {
      options = {
        document: fs.readFileSync(pathMedia),
        caption: bodyMessage,
        fileName: fileName,
        mimetype: mimeType
      };
    } else if (typeMessage === "image") {
      options = {
        image: fs.readFileSync(pathMedia),
        caption: bodyMessage
      };
    } else {
      options = {
        document: fs.readFileSync(pathMedia),
        caption: bodyMessage,
        fileName: fileName,
        mimetype: mimeType
      };
    }

    // =================================================================
    // ATUALIZAÇÃO SILENCIOSA DE GRUPOS
    // Garante que a Meta não rejeite a mídia (Drop Silencioso)
    // =================================================================
    if (ticket.isGroup) {
      await wbot.groupMetadata(number).catch(() => {});
    }

    const sentMessage = await wbot.sendMessage(
      number, 
      {
        ...options,
        contextInfo: { forwardingScore: isForwarded ? 2 : 0, isForwarded: isForwarded ? true : false }
      } as any
    );

    await ticket.update({ lastMessage: bodyMessage || media.filename });

    return sentMessage;
  } catch (err) {
    Sentry.captureException(err);
    console.log(err);
    throw new AppError("ERR_SENDING_WAPP_MSG");
  }
};

export default SendWhatsAppMedia;