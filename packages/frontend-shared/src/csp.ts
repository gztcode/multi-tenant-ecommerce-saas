/**
 * 内容安全策略（Content-Security-Policy，下称 CSP）响应头的拼装。
 *
 * 背景：`packages/frontend-shared/src/jwt-callback.ts` 把 accessToken 放进了
 * NextAuth 的 session，浏览器端一旦有 XSS，攻击者就能直接读走 session、
 * 用受害者身份去调管理端接口。没有 CSP 时，注入进来的 `<script>` 会被正常执行。
 *
 * 这里是**三个前端唯一的 CSP 事实来源**：三端各有一份 `src/proxy.ts`，
 * 内容逐字节相同，都调用本模块拼头。改策略只改这里。
 *
 * 为什么用 nonce 而不是纯 `'self'`：带 nonce 的 `script-src` 会让
 * `'unsafe-inline'` 失效——注入进来的内联脚本没有 nonce，直接被浏览器拦掉，
 * XSS 拿不到执行权。`'strict-dynamic'` 进一步让 `'self'` 失效，
 * 只有「带 nonce 的脚本」以及「由它动态加载的脚本」能跑。
 *
 * ⚠️ 前提：页面必须是**动态渲染**的。静态预渲染的 HTML 在构建期就把内联
 * flight 脚本烤死了，拿不到每次请求的 nonce → 浏览器按 CSP 拦掉 → 页面不响应。
 * 三端的根布局因此统一声明了 `dynamic = 'force-dynamic'`。
 */

/** 开发模式默认放行的媒体来源：本机 MinIO 的标准端口（见 AGENTS.md「本机标准端口」） */
export const DEV_DEFAULT_MEDIA_ORIGINS: readonly string[] = ['http://localhost:19000'];

export interface ContentSecurityPolicyOptions {
  /** 是否开发模式。开发模式额外放开 `unsafe-eval` 与本机 HMR 的 websocket */
  isDev: boolean;
  /** 每个请求随机生成的 nonce（base64）。**必填**：没有 nonce 的 script-src 等于没保护 */
  nonce?: string;
  /** 媒体来源 origin（MinIO / 对象存储），用于 `img-src` 与 `connect-src` */
  mediaOrigins?: readonly string[];
}

/**
 * 拼出 CSP 头值。
 *
 * 逐条说明为什么是这些值：
 *
 * - `default-src 'self'`：兜底只允许同源。
 * - `script-src 'self' 'nonce-<nonce>' 'strict-dynamic'`：内联脚本必须带 nonce，
 *   `'strict-dynamic'` 让 `'self'` 失效（否则同源被污染的脚本文件也能跑）。
 * - `style-src 'self' 'unsafe-inline'`：Next 与 storefront 的主题色都要注入内联
 *   `<style>`（`storefront/src/app/(shop)/layout.tsx` 用 `dangerouslySetInnerHTML`
 *   注入主题 CSS），组件上还有内联 `style` 属性 → 这条**必须**保留
 *   `'unsafe-inline'`。它只影响样式，不影响脚本执行。
 * - `img-src 'self' data: blob:` + 媒体来源：商品图来自 MinIO / 对象存储，
 *   `data:`、`blob:` 覆盖内联图与 `URL.createObjectURL` 预览。
 * - `connect-src 'self'` + 媒体来源：浏览器的接口调用全部走**同源** BFF
 *   （`/api/**`），不直连后端；只有商家后台直传 MinIO 的 `XMLHttpRequest`
 *   需要额外放行媒体来源。
 * - `frame-ancestors 'none'` / `object-src 'none'` / `base-uri 'self'` /
 *   `form-action 'self'`：禁止被嵌套、禁止插件、禁止改 base、禁止表单外发。
 *
 * @param options 运行环境与白名单
 * @returns 可直接写进响应头的 CSP 头值
 */
export function buildContentSecurityPolicy(
  options: ContentSecurityPolicyOptions,
): string {
  const { isDev, nonce, mediaOrigins = [] } = options;
  if (!nonce) {
    throw new Error(
      'buildContentSecurityPolicy：必须提供 nonce，否则 script-src 拦不住注入脚本',
    );
  }

  const scriptSrc = ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"];
  if (isDev) {
    // React 开发模式用 eval 还原服务端错误栈，生产构建里没有 eval。
    scriptSrc.push("'unsafe-eval'");
  }

  const connectSrc = ["'self'", ...mediaOrigins];
  if (isDev) {
    // next dev 的 HMR 走 websocket，同源规则对 ws:// 在部分浏览器上不生效，显式放行本机。
    connectSrc.push('ws://localhost:*', 'ws://127.0.0.1:*');
  }

  const media = mediaOrigins.length > 0 ? ` ${mediaOrigins.join(' ')}` : '';
  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrc.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob:${media}`,
    "font-src 'self'",
    `connect-src ${connectSrc.join(' ')}`,
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];

  return directives.join('; ');
}

/**
 * 解析媒体来源白名单（环境变量 `MEDIA_ORIGINS`，逗号分隔）。
 *
 * 非法来源**直接报错**，不做「悄悄放行」：`MEDIA_ORIGINS=*` 或写错协议，
 * 都会让 CSP 的图片/上传白名单形同虚设。三端的 `proxy.ts` 在**模块加载时**
 * 调用它，所以配错的表现是进程起不来（而不是带着一个假白名单上线）。
 *
 * @param value 环境变量原文
 * @returns 规范化后的 origin 列表（去重、去掉路径与尾部斜杠）
 */
export function parseOriginList(value: string | undefined | null): string[] {
  if (!value) {
    return [];
  }
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');

  const origins: string[] = [];
  for (const item of items) {
    const origin = normalizeOrigin(item);
    if (!origins.includes(origin)) {
      origins.push(origin);
    }
  }
  return origins;
}

/**
 * 决定用哪些媒体来源（三端 `proxy.ts` 在模块加载时调用一次）。
 *
 * 规则：
 * - 显式配置了 `MEDIA_ORIGINS` 就用它（非法值直接报错）；
 * - 没配置时，开发模式回落本机 MinIO 的标准端口（见 `DEV_DEFAULT_MEDIA_ORIGINS`），
 *   生产模式**不放行任何外部媒体来源**（默认收紧，宁可图片加载失败也不要放宽白名单）。
 *
 * @param value 环境变量 `MEDIA_ORIGINS` 的原文
 * @param isDev 是否开发模式
 * @returns 规范化后的 origin 列表
 */
export function resolveMediaOrigins(
  value: string | undefined | null,
  isDev: boolean,
): string[] {
  const configured = value?.trim() ?? '';
  if (configured !== '') {
    return parseOriginList(configured);
  }
  return isDev ? [...DEV_DEFAULT_MEDIA_ORIGINS] : [];
}

/**
 * 把一个来源规范化成 origin，不合法就抛错。
 *
 * @param item 单个来源原文
 * @returns 规范化后的 origin
 */
function normalizeOrigin(item: string): string {
  let url: URL;
  try {
    url = new URL(item);
  } catch {
    throw new Error(`parseOriginList：媒体来源「${item}」不是合法的 URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(
      `parseOriginList：媒体来源「${item}」的协议必须是 http/https（实际是 ${url.protocol}）`,
    );
  }
  if (!url.hostname) {
    throw new Error(`parseOriginList：媒体来源「${item}」缺少主机名`);
  }
  return url.origin;
}
