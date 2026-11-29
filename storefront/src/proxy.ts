/**
 * 内容安全策略（CSP）响应头下发。
 *
 * ⚠️ **Next 16 的文件约定是 `proxy.ts`**（`middleware.ts` 已废弃）：放在项目根
 *    或 `src/` 下、与 `app/` 同级，导出名为 `proxy` 的函数。
 *
 * 三端的这个文件**逐字节相同**：CSP 策略单源在 `@ecom/frontend-shared/csp`，
 * 这里只做三件事——生成 nonce、把 CSP 写进请求头与响应头。
 *
 * 为什么要写**请求头**：Next 渲染时生成的内联脚本（flight 数据、bootstrap
 * 脚本）需要拿到同一个 nonce 才会带上 `<script nonce="...">`，浏览器只认
 * nonce 匹配的脚本。Next 从**请求头**的 `content-security-policy` 里取 nonce
 * （见 `next/dist/server/app-render/get-script-nonce-from-header.js`），
 * 所以请求头、响应头必须一致。
 *
 * 为什么策略要「生产收紧、开发放宽」：见 `packages/frontend-shared/src/csp.ts`
 * 里的逐条说明。
 */
import { NextResponse, type NextRequest } from 'next/server';

import {
  buildContentSecurityPolicy,
  resolveMediaOrigins,
} from '@ecom/frontend-shared/csp';

/**
 * 是否开发模式。模块级求值：整个进程生命周期内不变，且构建期/启动期就能定下来。
 */
const IS_DEV = process.env.NODE_ENV === 'development';

/**
 * 媒体来源（MinIO / 对象存储）：商品图要从它加载（`img-src`），商家后台还把
 * 文件直传上去（`connect-src`）。
 *
 * ⚠️ 模块级求值：`MEDIA_ORIGINS` 写错时**进程启动即失败**（与 `auth.ts` 里
 *    `assertAuthSecret` 同一个套路），而不是线上每个请求都 500。不做「悄悄放行」。
 */
const MEDIA_ORIGINS = resolveMediaOrigins(process.env.MEDIA_ORIGINS, IS_DEV);

export function proxy(request: NextRequest) {
  // ⚠️ **每个请求一个新 nonce**：nonce 一旦被复用，攻击者就能从页面里读到它，
  //    再给注入的脚本标上同一个 nonce → CSP 形同虚设。
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');

  const csp = buildContentSecurityPolicy({
    isDev: IS_DEV,
    nonce,
    mediaOrigins: MEDIA_ORIGINS,
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: [
    {
      // API 路由与静态资源不是 HTML，nonce 对它们没有意义，直接放行不做处理。
      source: '/((?!api|_next/static|_next/image|favicon.ico).*)',
      // ⚠️ **预取请求不生成 nonce**：预取响应会被浏览器缓存，缓存里的 nonce
      //    与真正打开该页面时的 nonce 对不上 → 脚本被误拦（Next 官方文档的
      //    同款配置）。
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
