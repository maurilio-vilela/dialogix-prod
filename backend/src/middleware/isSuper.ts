import { Request, Response, NextFunction } from "express";
import AppError from "../errors/AppError";
import User from "../models/User";
import { logger } from "../utils/logger";

const isSuper = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
  try {
    const user = await User.findByPk(req.user.id);

    // Blindagem: Verifica se o usuário de fato existe antes de extrair a flag 'super'
    if (!user) {
      throw new AppError("Usuário não encontrado.", 404);
    }

    if (!user.super) {
      throw new AppError("Acesso restrito apenas para administradores Super.", 401);
    }

    return next();
  } catch (err: any) {
    logger.warn(`[isSuper] Bloqueio de acesso para o usuário ID ${req.user?.id}: ${err.message}`);
    throw new AppError(err.message || "Acesso não permitido", err.statusCode || 401);
  }
};

export default isSuper;