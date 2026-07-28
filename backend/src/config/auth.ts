export default {
  secret: process.env.JWT_SECRET || "mysecret",
  expiresIn: "1d", // Sessão de 1 dia de trabalho. Fim das quedas a cada 15 minutos.
  refreshSecret: process.env.JWT_REFRESH_SECRET || "myanothersecret",
  refreshExpiresIn: "7d" // Token de renovação segura por 1 semana
};