import { Request, Response, NextFunction } from "express";
import AppError from "../errors/AppError";
import { logger } from "../utils/logger";

type TokenPayload = {
  token?: string;
};

const envTokenAuth = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const envToken = process.env.ENV_TOKEN;

  // Blindagem: Se não houver token no .env, bloqueia a rota para não abrir brechas acidentais
  if (!envToken) {
    logger.error("[EnvTokenAuth] ENV_TOKEN não está configurado nas variáveis de ambiente!");
    throw new AppError("Erro interno de configuração de segurança.", 500);
  }

  const { token: bodyToken } = req.body as TokenPayload;
  const { token: queryToken } = req.query as TokenPayload;

  if (queryToken === envToken || bodyToken === envToken) {
    return next();
  }

  logger.warn(`[EnvTokenAuth] Tentativa de acesso bloqueada. Token fornecido inválido.`);
  throw new AppError("Token inválido", 403);
};

export default envTokenAuth;