import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { SessionSync } from "@/components/session/session-sync";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "平台超管后台",
  description: "多租户电商 SaaS 平台 · 平台超管后台",
};

/**
 * ⚠️ **必须动态渲染**：CSP 走的是「每个请求一个新 nonce」，Next 自己生成的
 *    内联脚本要带上这个 nonce 才会被浏览器放行。静态预渲染的 HTML 在**构建期**
 *    就把内联脚本烤死了，拿不到请求时的 nonce → 浏览器按 CSP 拦掉 → 页面不响应。
 *    本仓库绝大多数路由本来就要查库/调接口（已经是动态渲染），这里只是把
 *    `/_not-found`、`/login` 这类静态路由也拉齐。
 */
export const dynamic = "force-dynamic";

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    /* ⚠️ **字体变量必须留在 `<html>` 上**：`:root`（= `<html>`）声明
        `--brand-font-sans: var(--font-geist-sans)`，而自定义属性的 `var()`
        替换发生在**声明它的那个元素上** —— 若 `--font-geist-sans` 只挂在
        `<body>` 上，`<html>` 处解析不到 → `--brand-font-sans` 变成无效值，
        且 `<body>` 的同名变量**不会来补救** → 商家改字体前台看不到变化。
        挪到 `<body>` 会让品牌字体失效。 */
    <html
      lang="zh-CN"
      className={`${geistSans.variable} ${geistMono.variable}`}
    >
      <body className="antialiased">
        {children}
        {/* 会话同步：把刷新后的会话 cookie 送回浏览器，并协调多标签页。
            挂在根 layout 上，所以**每个页面**都会跑一次。 */}
        <SessionSync />
      </body>
    </html>
  );
}