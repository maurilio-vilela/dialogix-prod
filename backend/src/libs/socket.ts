import { Server as SocketIO } from "socket.io";
import { Server } from "http";
import { verify } from "jsonwebtoken";

import AppError from "../errors/AppError";
import { logger } from "../utils/logger";
import User from "../models/User";
import Queue from "../models/Queue";
import Ticket from "../models/Ticket";
import authConfig from "../config/auth";
import { CounterManager } from "./counter";
import { SocketRateLimiter } from "./rateLimiter";
import { PayloadValidator } from "./validators";
import { SocketCrypto } from "./socketCrypto";

interface TokenPayload {
  id: string;
  iat: number;
  exp: number;
}

let io: SocketIO;

// CALIBRAÇÃO DE UX: Aumentado de 20 para 100 eventos no pico, para permitir aos atendentes
// transitar rapidamente entre tickets sem que a proteção de segurança trave as atualizações de ecrã.
const rateLimiter = new SocketRateLimiter(1000, 100);

const socketCrypto = new SocketCrypto();

export const initIO = (httpServer: Server): SocketIO => {
  io = new SocketIO(httpServer, {
    cors: {
      origin: process.env.FRONTEND_URL
    },
    path: "/socket.io/",
    connectTimeout: 10000,
    allowUpgrades: true,
    transports: ["websocket"]
  });

  if (process.env.NODE_ENV === "production" && !process.env.BACKEND_URL?.startsWith("https")) {
    logger.warn(
      "O servidor está em produção, mas não está usando HTTPS. Recomendamos configurar SSL para maior segurança."
    );
  }

  io.use((socket, next) => {
    try {
      const { token } = socket.handshake.query;

      if (!token || typeof token !== "string") {
        return next(new Error("Authentication error"));
      }

      const decoded = verify(token, authConfig.secret);
      const tokenData = decoded as TokenPayload;

      if (!tokenData || !tokenData.id) {
        return next(new Error("Authentication error"));
      }

      const now = Math.floor(Date.now() / 1000);
      if (tokenData.exp && tokenData.exp < now) {
        return next(new Error("Token expired"));
      }

      socket.data.tokenData = tokenData;
      next();
    } catch (error: any) {
      next(new Error("Authentication error"));
    }
  });

  io.on("connection", async socket => {
    // Rebaixado de INFO para DEBUG para não poluir os logs diários de produção a cada F5
    logger.debug(`Client connected: ${socket.id} from ${socket.handshake.address}`);

    const tokenData = socket.data.tokenData as TokenPayload;
    const counters = new CounterManager();

    let user: User | null = null;
    const userId = tokenData?.id;

    if (!userId || userId === "undefined" || userId === "null") {
      socket.disconnect();
      return;
    }

    try {
      user = await User.findByPk(userId, { include: [Queue] });

      if (!user) {
        socket.disconnect();
        return;
      }

      user.online = true;
      await user.save();
    } catch (error: any) {
      logger.error(`Error fetching user data: ${error.message}`);
      socket.disconnect();
      return;
    }

    socket.join(`company-${user.companyId}-mainchannel`);
    socket.join(`user-${user.id}`);

    socket.use((packet, next) => {
      try {
        const [eventName, packetData] = packet;
        const currentUserId = user?.id?.toString();

        if (!currentUserId) {
          return next(new Error("User not authenticated"));
        }

        if (rateLimiter.isRateLimited(currentUserId, eventName)) {
          // Rebaixado para silencioso. O bloqueio atua, mas sem disparar falsos positivos de erro para o frontend.
          logger.debug(`[RateLimit-Info] Throttle momentâneo para user ${currentUserId} em ${eventName}`);
          return next(new Error(`Rate limit exceeded for event ${eventName}`));
        }

        if (
          (eventName === "joinChatBox" || eventName === "leaveChatBox") &&
          (packetData === undefined ||
            packetData === null ||
            packetData === "" ||
            packetData === "undefined" ||
            packetData === "null")
        ) {
          return next();
        }

        if (
          eventName.startsWith("encrypted:") &&
          packetData &&
          typeof packetData === "object" &&
          "encrypted" in packetData &&
          "iv" in packetData
        ) {
          try {
            const originalEvent = eventName.replace("encrypted:", "");
            const { payload } = socketCrypto.decryptPacket({
              event: originalEvent,
              encrypted: (packetData as any).encrypted,
              iv: (packetData as any).iv
            });

            packet[0] = originalEvent;
            packet[1] = payload;

            if (
              (originalEvent === "joinChatBox" || originalEvent === "leaveChatBox") &&
              (payload === undefined ||
                payload === null ||
                payload === "" ||
                payload === "undefined" ||
                payload === "null")
            ) {
              return next();
            }

            PayloadValidator.validateEventPayload(originalEvent, payload);
            return next();
          } catch (cryptoError: any) {
            return next(new Error("Erro na descriptografia: formato inválido"));
          }
        }

        try {
          PayloadValidator.validateEventPayload(eventName, packetData);
        } catch (validationError: any) {
          return next(new Error(`Invalid payload for event ${eventName}: ${validationError.message}`));
        }

        return next();
      } catch (error: any) {
        return next(new Error("Error processing request"));
      }
    });

    const originalEmit = socket.emit.bind(socket);
    socket.emit = function (event: string, ...args: any[]): any {
      if (event.startsWith("socket.") || event === "error" || event === "ready") {
        return originalEmit(event, ...args);
      }

      try {
        const payload = args[0];
        const encryptedPacket = socketCrypto.encryptPacket(event, payload);
        return originalEmit(`encrypted:${event}`, encryptedPacket);
      } catch (error: any) {
        return originalEmit(event, ...args);
      }
    };

    socket.on("joinChatBox", async (ticketId: string) => {
      if (!ticketId || ticketId === "undefined" || ticketId === "null") return;

      try {
        const ticket = await Ticket.findByPk(ticketId);

        if (!ticket || ticket.companyId !== user!.companyId) return;

        if (ticket.userId !== user!.id && user!.profile !== "admin") return;

        let c: number;
        if ((c = counters.incrementCounter(`ticket-${ticketId}`)) === 1) {
          socket.join(ticketId);
        }
      } catch (error: any) {
        logger.error(`Error in joinChatBox: ${error.message}`);
      }
    });

    socket.on("leaveChatBox", async (ticketId: string) => {
      if (!ticketId || ticketId === "undefined" || ticketId === "null") return;

      let c: number;
      if ((c = counters.decrementCounter(`ticket-${ticketId}`)) === 0) {
        socket.leave(ticketId);
      }
    });

    socket.on("joinNotification", async () => {
      try {
        let c: number;
        if ((c = counters.incrementCounter("notification")) === 1) {
          if (user!.profile === "admin") {
            socket.join(`company-${user!.companyId}-notification`);
          } else {
            user!.queues.forEach(queue => {
              socket.join(`queue-${queue.id}-notification`);
            });

            if (user!.allTicket === "enabled") {
              socket.join("queue-null-notification");
            }
          }
        }
      } catch (error: any) {
        logger.error(`Error in joinNotification: ${error.message}`);
      }
    });

    socket.on("leaveNotification", async () => {
      let c: number;
      if ((c = counters.decrementCounter("notification")) === 0) {
        if (user!.profile === "admin") {
          socket.leave(`company-${user!.companyId}-notification`);
        } else {
          user!.queues.forEach(queue => {
            socket.leave(`queue-${queue.id}-notification`);
          });

          if (user!.allTicket === "enabled") {
            socket.leave("queue-null-notification");
          }
        }
      }
    });

    socket.on("joinTickets", (status: string) => {
      if (counters.incrementCounter(`status-${status}`) === 1) {
        if (user!.profile === "admin") {
          socket.join(`company-${user!.companyId}-${status}`);
        } else if (status === "pending") {
          user!.queues.forEach(queue => {
            socket.join(`queue-${queue.id}-pending`);
          });

          if (user!.allTicket === "enabled") {
            socket.join("queue-null-pending");
          }
        }
      }
    });

    socket.on("leaveTickets", (status: string) => {
      if (counters.decrementCounter(`status-${status}`) === 0) {
        if (user!.profile === "admin") {
          socket.leave(`company-${user!.companyId}-${status}`);
        } else if (status === "pending") {
          user!.queues.forEach(queue => {
            socket.leave(`queue-${queue.id}-pending`);
          });

          if (user!.allTicket === "enabled") {
            socket.leave("queue-null-pending");
          }
        }
      }
    });

    socket.on("disconnect", async () => {
      try {
        if (user) {
          user.online = false;
          await user.save();
        }
      } catch (error: any) {
        logger.error(`Error updating user status on disconnect: ${error.message}`);
      }
    });

    socket.on("error", (err: any) => {
      // Ignora o erro nativo do socket limit, pois já lidamos com ele preventivamente
      if (!err.message?.includes("Rate limit")) {
         logger.error(`Socket error for user ${user?.id}: ${err.message}`);
      }
    });

    socket.emit("ready");
  });

  process.on("SIGTERM", () => {
    io.close();
    rateLimiter.dispose();
  });

  return io;
};

export const getIO = (): SocketIO => {
  if (!io) {
    throw new AppError("Socket IO not initialized");
  }
  return io;
};