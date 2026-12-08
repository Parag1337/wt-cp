import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import { env } from "./config/env.js";
import {
  errorHandler,
  notFound,
} from "./middleware/error.middleware.js";
import authRouter from "./routes/auth.routes.js";
import productRouter from "./routes/product.routes.js";
import inquiryRouter from "./routes/inquiry.routes.js";
import cartRouter from "./routes/cart.routes.js";
import addressRouter from "./routes/address.routes.js";
import orderRouter from "./routes/order.routes.js";
import adminRouter from "./routes/admin.routes.js";
import adminAuthRouter from "./routes/admin.auth.routes.js";
import paymentRouter from "./routes/payment.routes.js";

export const app = express();

app.disable("x-powered-by");
// Render terminates TLS at its proxy; trust one proxy hop so rate limiting and
// logging see the real client IP in production.
if (env.nodeEnv === "production") {
  app.set("trust proxy", 1);
}

app.use(
  cors({
    origin: env.clientOrigin,
    credentials: true,
  })
);

// Webhook endpoint needs the raw body for HMAC verification; mount before JSON parser.
app.use("/api/payments", paymentRouter);

app.use(express.json({ limit: "100kb" }));
app.use(cookieParser());

app.use("/uploads", express.static(env.storage.staticRoot));

app.get("/api/health", (_req, res) => {
  res.json({ success: true, message: "OK" });
});

app.use("/api/auth", authRouter);
app.use("/api", productRouter);
app.use("/api", inquiryRouter);
app.use("/api/cart", cartRouter);
app.use("/api/addresses", addressRouter);
app.use("/api/orders", orderRouter);

// Admin credential endpoints must be mounted BEFORE adminRouter: that router
// applies `authenticate` + `requireAdmin` to every path under /api/admin, so a
// login request reaching it would always be rejected with 401.
app.use("/api/admin/auth", adminAuthRouter);
app.use("/api/admin", adminRouter);

app.use(notFound);
app.use(errorHandler);
