import { Request, Response, NextFunction } from "express";
import AppError from "../errors/AppError";
import Whatsapp from "../models/Whatsapp";
import { logger } from "../utils/logger";

const tokenAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    // Blindagem 1: Verifica se o cabeçalho realmente existe
    if (!req.headers.authorization) {
      throw new AppError("Token de autorização não fornecido.", 401);
    }

    const token = req.headers.authorization.replace(/Bearer /i, "").trim();
    
    // Blindagem 2: Evita query com token vazio
    if (!token) {
      throw new AppError("Formato de token inválido.", 401);
    }

    const whatsapp = await Whatsapp.findOne({ where: { token } });
    
    if (whatsapp) {
      req.params = {
        whatsappId: whatsapp.id.toString()
      };
    } else {
      throw new AppError("Conexão WhatsApp não encontrada para este token.", 401);
    }
  } catch (err: any) {
    logger.warn(`[TokenAuth] Tentativa de acesso não autorizada: ${err.message}`);
    // Padroniza a resposta de erro
    throw new AppError(err.message || "Acesso não permitido", err.statusCode || 401);
  }

  return next();
};

export default tokenAuth;