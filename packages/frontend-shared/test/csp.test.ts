import { describe, expect, it } from 'vitest';

import {
  buildContentSecurityPolicy,
  parseOriginList,
  resolveMediaOrigins,
} from '../src/csp';

/**
 * CSP 指令拼装的用例。
 *
 * 这个函数是三个前端「唯一的 CSP 事实来源」：生产环境一旦漏放行某个来源，
 * 页面直接白屏（图片挂掉、脚本被拦）；一旦放行得太宽（`*`、`unsafe-inline`
 * 进 script-src），审计要的「XSS 不能直接读走 session」就失效了。
 * 所以每条指令都要钉死。
 */
describe('buildContentSecurityPolicy：生产模式', () => {
  const csp = buildContentSecurityPolicy({
    isDev: false,
    nonce: 'abc123',
    mediaOrigins: ['http://localhost:19000'],
  });

  it('默认只允许同源', () => {
    expect(csp).toContain("default-src 'self'");
  });

  it('script-src 用 nonce + strict-dynamic，且不含 unsafe-inline / unsafe-eval', () => {
    expect(csp).toContain("script-src 'self' 'nonce-abc123' 'strict-dynamic'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).not.toContain('unsafe-eval');
  });

  it('禁止被嵌套、被当成 base、被当成 object', () => {
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("form-action 'self'");
  });

  it('style-src 保留 unsafe-inline（Next 与主题色都要注入内联样式）', () => {
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
  });

  it('img-src / connect-src 放行媒体来源，字体只走同源', () => {
    expect(csp).toContain("img-src 'self' data: blob: http://localhost:19000");
    expect(csp).toContain("connect-src 'self' http://localhost:19000");
    expect(csp).toContain("font-src 'self'");
  });

  it('没有媒体来源时只留同源与内联兜底', () => {
    const bare = buildContentSecurityPolicy({ isDev: false, nonce: 'abc123' });
    expect(bare).toContain("img-src 'self' data: blob:");
    expect(bare).toContain("connect-src 'self'");
  });

  it('缺 nonce 直接报错（没有 nonce 的 script-src 等于没保护）', () => {
    expect(() => buildContentSecurityPolicy({ isDev: false })).toThrow(/nonce/);
  });
});

describe('buildContentSecurityPolicy：开发模式', () => {
  const csp = buildContentSecurityPolicy({
    isDev: true,
    nonce: 'abc123',
    mediaOrigins: ['http://localhost:19000'],
  });

  it('放开 unsafe-eval（React dev 还原服务端错误栈要用 eval）', () => {
    expect(csp).toContain("'unsafe-eval'");
  });

  it('放开本机 HMR 的 websocket', () => {
    expect(csp).toContain('ws://localhost:*');
  });
});

describe('parseOriginList：媒体来源白名单解析', () => {
  it('逗号分隔、去掉空格与尾部斜杠', () => {
    expect(
      parseOriginList('http://localhost:19000, https://cdn.example.com/ '),
    ).toEqual(['http://localhost:19000', 'https://cdn.example.com']);
  });

  it('空值返回空数组', () => {
    expect(parseOriginList(undefined)).toEqual([]);
    expect(parseOriginList('')).toEqual([]);
    expect(parseOriginList('  ,  ')).toEqual([]);
  });

  it('去重', () => {
    expect(parseOriginList('http://localhost:19000,http://localhost:19000')).toEqual([
      'http://localhost:19000',
    ]);
  });

  it('非法来源直接报错，不做「悄悄放行」', () => {
    expect(() => parseOriginList('*')).toThrow(/来源/);
    expect(() => parseOriginList('javascript:alert(1)')).toThrow(/来源/);
    expect(() => parseOriginList('localhost:19000')).toThrow(/来源/);
  });
});

describe('resolveMediaOrigins：媒体来源的取值优先级', () => {
  it('显式配置优先于默认值', () => {
    expect(resolveMediaOrigins('https://cdn.example.com', true)).toEqual([
      'https://cdn.example.com',
    ]);
  });

  it('没配置时开发模式回落本机 MinIO 标准端口', () => {
    expect(resolveMediaOrigins(undefined, true)).toEqual([
      'http://localhost:19000',
    ]);
  });

  it('没配置时生产模式不放行任何外部媒体来源', () => {
    expect(resolveMediaOrigins(undefined, false)).toEqual([]);
    expect(resolveMediaOrigins('   ', false)).toEqual([]);
  });

  it('配错了直接报错（配置问题要在启动时暴露）', () => {
    expect(() => resolveMediaOrigins('*', false)).toThrow(/来源/);
  });
});
