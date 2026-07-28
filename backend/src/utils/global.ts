import { WAMessage, WASocket, proto } from "whaileys";
import { Store } from "../libs/store";
import { logger } from "./logger";

type Session = WASocket & {
  id?: number;
  store?: Store;
  lidMappingStore?: any;
};

export const map_msg = new Map<any, any>();

export const getContactIdentifier = (contact: any): string => {
  if (!contact) {
    return '';
  } else if (contact?.dataValues) {
    contact = contact.dataValues;
  }
  return contact.number;
};

export const buildContactAddress = (contact: any, isGroup: boolean): string => {
  const contactId = getContactIdentifier(contact);
  const domain = isGroup ? "@g.us" : contactId.includes("@") ? "" : "@s.whatsapp.net";
  return `${contactId}${domain}`;
};

const extractPhoneNumber = (jid: string): string => {
  if (!jid || typeof jid !== 'string') return '';
  const cleanNumber = jid.replace(/[^0-9]/g, "");
  return cleanNumber.slice(0, 15);
};

const getLIDMappingStore = (wbot: Session): any => {
  try {
    return wbot.lidMappingStore || (wbot as any).lidMappingStore || null;
  } catch (error: any) {
    return null;
  }
};

export const getJidFromMessage = async (message: WAMessage | proto.IWebMessageInfo, wbot: Session): Promise<string> => {
  if (!message || !message.key) {
    throw new Error('Mensagem inválida: propriedade key não encontrada');
  }
  
  const { key } = message;
  const { remoteJid, participant } = key;
  const keyExtended = key as any;
  const remoteJidAlt = keyExtended.remoteJidAlt;
  const participantAlt = keyExtended.participantAlt;
  
  let jid = '';

  // Extração Nativa e Direta
  if (remoteJid && remoteJid.includes('@s.whatsapp.net')) jid = remoteJid;
  else if (remoteJidAlt && remoteJidAlt.includes('@s.whatsapp.net')) jid = remoteJidAlt;
  else if (participant && participant.includes('@s.whatsapp.net')) jid = participant;
  else if (participantAlt && participantAlt.includes('@s.whatsapp.net')) jid = participantAlt;

  // =================================================================
  // PLANO B (FALLBACK): Apenas consulta a Store se não tiver encontrado o JID
  // =================================================================
  if (!jid) {
    const lidMappingStore = getLIDMappingStore(wbot);
    if (lidMappingStore) {
      const jidForPN = await lidMappingStore.getPNForLID(remoteJid);
      if (jidForPN && jidForPN.includes('@s.whatsapp.net')) {
        jid = jidForPN;
      }
    }
  }

  // Sanitização do Identificador Final
  if (jid) {
      const jidSplitedPontos = jid.split(':')[0];
      const jidSplitedArroba = jid.split('@')[1];
      jid = jidSplitedPontos.includes('@') ? jid : `${jidSplitedPontos}@${jidSplitedArroba}`;
  } else {
      // Registo rebaixado para "debug" em vez de erro para não poluir os logs
      logger.debug(`[getJidFromMessage] O JID não pôde ser resolvido para o remetente.`);
  }

  return jid || '';
};

export const getLidFromMessage = async (message: WAMessage | proto.IWebMessageInfo, wbot: Session): Promise<string> => {
  if (!message || !message.key) {
    throw new Error('Mensagem inválida: propriedade key não encontrada');
  }
  
  const { key } = message;
  const { remoteJid, participant } = key;
  const keyExtended = key as any;
  const remoteJidAlt = keyExtended.remoteJidAlt;
  const participantAlt = keyExtended.participantAlt;

  let lid = '';

  // Verifica rapidamente se há algum indício de LID nativo antes de procurar a fundo
  const hasLidIndicator = 
    remoteJid?.includes('@lid') || 
    remoteJidAlt?.includes('@lid') || 
    participant?.includes('@lid') || 
    participantAlt?.includes('@lid');

  if (!hasLidIndicator) {
    // Se não for LID na raiz, também só verificamos a store num caso extremo
    const lidMappingStore = getLIDMappingStore(wbot);
    if (lidMappingStore) {
      const lidForPN = await lidMappingStore.getLIDForPN(remoteJid);
      if (lidForPN && lidForPN.includes('@lid')) {
        return lidForPN;
      }
    }
    return ''; // Retorna vazio silenciosamente, afinal, é uma mensagem normal sem LID
  }

  // Extração Nativa Direta
  if (remoteJid && remoteJid.includes('@lid')) lid = remoteJid;
  else if (remoteJidAlt && remoteJidAlt.includes('@lid')) lid = remoteJidAlt;
  else if (participant && participant.includes('@lid')) lid = participant;
  else if (participantAlt && participantAlt.includes('@lid')) lid = participantAlt;

  return lid;
};