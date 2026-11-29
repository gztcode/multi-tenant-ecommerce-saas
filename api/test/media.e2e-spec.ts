import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { createPrismaAdapter } from '../src/common/db/prisma-adapter';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { AppModule } from '../src/app.module';
import { TenantContextInterceptor } from '../src/modules/tenancy/tenant-context.interceptor';
import { TenantPrismaService } from '../src/common/tenant/tenant-prisma.service';
import { tenantContext } from '../src/common/tenant/tenant-context';
import { MediaService } from '../src/modules/media/media.service';
import { MinioService } from '../src/modules/media/storage/minio.service';
import { resolveMinioConfig } from '../src/modules/media/storage/minio-config';
import { http } from './helpers';
import { createMerchant } from './merchant-fixture';

/** 签发上传凭证接口的响应体 */
interface UploadUrlResponseBody {
  media: {
    id: string;
    tenantId: string;
    key: string;
    url: string;
    mime: string;
    size: number;
    status: string;
    uploadedBy: string;
    deletedAt: string | null;
  };
  uploadUrl: string;
}

interface MediaResponseBody {
  id: string;
  status: string;
  size: number;
  deletedAt: string | null;
}

interface MediaListBody {
  items: MediaResponseBody[];
  total: number;
  page: number;
  pageSize: number;
}

/** supertest 的 response.body 是 any，集中做一次类型收敛 */
function uploadBody(response: { body: unknown }): UploadUrlResponseBody {
  return response.body as UploadUrlResponseBody;
}

function mediaBody(response: { body: unknown }): MediaResponseBody {
  return response.body as MediaResponseBody;
}

function mediaListBody(response: { body: unknown }): MediaListBody {
  return response.body as MediaListBody;
}

/**
 * 构造一段「带真实 JPEG 文件头」的字节。
 *
 * ⚠️ 阶段 11 起 `confirm` 会复核 magic bytes：presigned PUT 的 Content-Type
 * 是**客户端自报**的，只看它等于放行任意内容（改了扩展名的 HTML/可执行文件
 * 照样能过）。所以测试里直传的对象必须带头，否则 confirm 会被 400 拦下，
 * 用例根本走不到它真正要断言的那一步。
 *
 * 头是 JPEG SOI + JFIF（FF D8 FF E0），`isMagicMatched` 只认前三字节。
 */
function jpegBytes(size: number, fill = 0): Buffer<ArrayBuffer> {
  // ⚠️ 用 `Buffer.alloc` + `set`，不要用 `Buffer.concat`：
  // 后者返回 `Buffer<ArrayBufferLike>`，而 fetch 的 `BodyInit` 只收
  // `Buffer<ArrayBuffer>`（tsc TS2769）。返回类型也要写全泛型参数，
  // 写成裸 `Buffer` 同样会被摊宽成 ArrayBufferLike 而报错。
  const bytes = Buffer.alloc(size, fill);
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return bytes;
}

/**
 * 用后端凭据直接往 bucket 写对象，绕过 presigned URL。
 *
 * ⚠️ 只用于构造「对象已进存储」的场景（如历史遗留的超限对象）：
 *    审计 L1 之后，经签名 URL 的 PUT 已被 content-length 约束，
 *    客户端再也造不出「申报 1KB、实传 6MB」的对象。
 */
async function putObjectDirect(
  key: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  const config = resolveMinioConfig();
  const client = new S3Client({
    endpoint: config.internalEndpoint,
    region: config.region,
    credentials: {
      accessKeyId: config.accessKey,
      secretAccessKey: config.secretKey,
    },
    forcePathStyle: true,
  });
  try {
    await client.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        ContentType: contentType,
        Body: body,
      }),
    );
  } finally {
    client.destroy();
  }
}

/**
 * 媒体上传 (e2e)
 *
 * 这个套件要证明六件事：
 * 1. 签发凭证返回 mediaId 与**真的可用的** presigned URL（host 是浏览器可达的
 *    localhost:19000，不是容器内的 minio:9000）；
 * 2. 类型白名单真的生效，且被拒时**没有任何记录写进库**；
 * 3. 大小上限真的生效，同样不留下脏记录；
 * 4. 没上传就 confirm 会被拒，且状态仍留在 PENDING；
 * 5. 真实 PUT 上传后 confirm 成功，size 取**对象真实字节数**而非客户端申报值；
 * 6. 租户隔离在媒体上生效，孤儿清理跨租户且只动「对象不存在」的那些。
 */
describe('媒体上传 (e2e)', () => {
  let app: INestApplication;
  let prisma: TenantPrismaService;
  let mediaService: MediaService;
  let minio: MinioService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    // 与 main.ts 保持一致
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalInterceptors(app.get(TenantContextInterceptor));
    await app.init();

    prisma = app.get(TenantPrismaService);
    mediaService = app.get(MediaService);
    minio = app.get(MinioService);
  });

  afterAll(async () => {
    await app.close();
  });

  /** 在指定租户的上下文里查库；必须 async 回调，否则上下文不传播 */
  function asTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    return tenantContext.run({ tenantId, userId: null, role: null }, async () =>
      fn(),
    );
  }

  /** 签发一次上传凭证并返回解析后的响应体 */
  async function issueUploadUrl(
    token: string,
    payload: { filename: string; mime: string; size: number },
  ): Promise<UploadUrlResponseBody> {
    const response = await http(app)
      .post('/api/v1/media/upload-url')
      .set('authorization', `Bearer ${token}`)
      .send(payload)
      .expect(201);
    return uploadBody(response);
  }

  it('签发上传凭证：返回 mediaId 与 presigned URL', async () => {
    const merchant = await createMerchant(app, prisma);

    const body = await issueUploadUrl(merchant.token, {
      filename: 'a.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });

    expect(body.media.id).toBeTruthy();
    expect(body.uploadUrl).toContain('X-Amz-Signature');
    expect(body.media.status).toBe('PENDING');

    // 记录归属与登记内容都要对：只断言 media.id 存在的话，
    // 上面三行在「什么都没做」的返回体下也可能是绿的
    expect(body.media.tenantId).toBe(merchant.tenantId);
    expect(body.media.mime).toBe('image/jpeg');
    expect(body.media.size).toBe(1024);
    expect(body.media.deletedAt).toBeNull();
    // key 带租户前缀 + 扩展名由 mime 推断（不信任客户端的 filename）
    expect(body.media.key).toMatch(
      new RegExp(`^${merchant.tenantId}/\\d{4}/\\d{2}/[0-9a-f]{24}\\.jpg$`),
    );
    expect(body.media.url).toBe(
      `${process.env.MINIO_PUBLIC_URL ?? 'http://localhost:19000'}/${minio.getBucketName()}/${body.media.key}`,
    );

    // 库里确实有一行 PENDING 记录（接口返回不能自证落库）
    await asTenant(merchant.tenantId, async () => {
      const stored = await prisma.media.findFirst({
        where: { id: body.media.id },
      });
      expect(stored?.status).toBe('PENDING');
      expect(stored?.key).toBe(body.media.key);
    });
  });

  it('presigned URL 的 host 是浏览器可达的地址，不是容器内的服务名', async () => {
    const merchant = await createMerchant(app, prisma);

    const body = await issueUploadUrl(merchant.token, {
      filename: 'a.png',
      mime: 'image/png',
      size: 1024,
    });

    // 签名绑定 host：签发时若用了 minio:9000，浏览器根本解析不了这个主机名。
    // 这里直接断言 URL 里不含容器服务名。
    expect(body.uploadUrl).not.toContain('minio:9000');
    const host = new URL(body.uploadUrl).host;
    expect(host).toBe(
      new URL(process.env.MINIO_ENDPOINT ?? 'http://localhost:19000').host,
    );
    // presigned PUT 必须带签名与限定有效期
    expect(body.uploadUrl).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
    expect(body.uploadUrl).toContain('X-Amz-Expires=');
  });

  it('拒绝非白名单的图片类型', async () => {
    const merchant = await createMerchant(app, prisma);

    await http(app)
      .post('/api/v1/media/upload-url')
      .set('authorization', `Bearer ${merchant.token}`)
      .send({ filename: 'a.exe', mime: 'application/x-msdownload', size: 1024 })
      .expect(400);

    // ⚠️ 只看 400 是恒真的（400 也可能来自别的校验），必须查库确认真的什么都没写
    await asTenant(merchant.tenantId, async () => {
      expect(
        await prisma.media.count({
          where: { mime: 'application/x-msdownload' },
        }),
      ).toBe(0);
      expect(await prisma.media.count()).toBe(0);
    });
  });

  it('拒绝超过大小上限的文件', async () => {
    const merchant = await createMerchant(app, prisma);

    const rejected = await http(app)
      .post('/api/v1/media/upload-url')
      .set('authorization', `Bearer ${merchant.token}`)
      .send({ filename: 'a.jpg', mime: 'image/jpeg', size: 99999999 })
      .expect(400);

    // 断言错误文案本身：光断言 400 挡不住「因为别的原因被拒」的实现
    expect((rejected.body as { message: string }).message).toContain('上限');

    // 超限时同样不能留下 PENDING 脏记录
    await asTenant(merchant.tenantId, async () => {
      expect(await prisma.media.count()).toBe(0);
    });
  });

  it('大小上限之内的文件被放行：不能把守卫写死成「一律拒绝」', async () => {
    const merchant = await createMerchant(app, prisma);

    // 上限是 MEDIA_MAX_SIZE（默认 5MB）。刚好等于上限应当通过——
    // 少了这条，上一条「超限被拒」在「全部拒绝」的错误实现下同样会绿。
    const maxSize = Number(process.env.MEDIA_MAX_SIZE ?? 5242880);
    const body = await issueUploadUrl(merchant.token, {
      filename: 'edge.jpg',
      mime: 'image/jpeg',
      size: maxSize,
    });
    expect(body.media.size).toBe(maxSize);
  });

  it('确认一个没上传的文件会被拒绝', async () => {
    const merchant = await createMerchant(app, prisma);

    const created = await issueUploadUrl(merchant.token, {
      filename: 'a.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });

    const rejected = await http(app)
      .post(`/api/v1/media/${created.media.id}/confirm`)
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(400);

    expect((rejected.body as { message: string }).message).toContain(
      '尚未上传',
    );

    // 被拒之后状态必须还停在 PENDING，不能被 confirm 顺手改成 READY
    await asTenant(merchant.tenantId, async () => {
      const stored = await prisma.media.findFirst({
        where: { id: created.media.id },
      });
      expect(stored?.status).toBe('PENDING');
    });
  });

  it('真实上传后确认成功，状态变 READY', async () => {
    const merchant = await createMerchant(app, prisma);

    const created = await issueUploadUrl(merchant.token, {
      filename: 'a.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });

    // 用后端自己的 fetch 直传（模拟浏览器 PUT）
    const bytes = jpegBytes(1024, 7);
    const put = await fetch(created.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg' },
      body: bytes,
    });
    expect(put.ok).toBe(true);

    const confirmed = await http(app)
      .post(`/api/v1/media/${created.media.id}/confirm`)
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(201);

    expect(mediaBody(confirmed).status).toBe('READY');
    expect(mediaBody(confirmed).size).toBe(1024);

    // 库里也是 READY（接口返回不能自证落库）
    await asTenant(merchant.tenantId, async () => {
      const stored = await prisma.media.findFirst({
        where: { id: created.media.id },
      });
      expect(stored?.status).toBe('READY');
    });
  });

  it('签名里带长度约束：超过申报大小的上传在存储层被拒绝', async () => {
    const merchant = await createMerchant(app, prisma);

    const created = await issueUploadUrl(merchant.token, {
      filename: 'small.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });

    // ⛔ 审计 L1：签发时只校验客户端自报的 size 是不够的——presigned PUT
    //    的签名里若不包含 content-length，凭证就等价于「多大都能传」，
    //    超限文件会先落盘、再由 confirm 事后删除（存储与带宽已经被消耗）。
    //    这里先断言签名的 SignedHeaders 里确实有 content-length。
    const signedHeaders = new URL(created.uploadUrl).searchParams.get(
      'X-Amz-SignedHeaders',
    );
    expect(signedHeaders).toContain('content-length');

    // 申报 1KB、真发 2KB：content-length 与签名不符，MinIO 直接 403
    const oversize = await fetch(created.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg' },
      body: jpegBytes(2048, 3),
    });
    expect(oversize.ok).toBe(false);
    expect(oversize.status).toBe(403);

    // 超限请求没有留下对象：confirm 仍按「尚未上传」拒绝，
    // 而不是走到「读真实大小、超限再删」那条事后补救路径。
    const notUploaded = await http(app)
      .post(`/api/v1/media/${created.media.id}/confirm`)
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(400);
    expect((notUploaded.body as { message: string }).message).toContain(
      '尚未上传',
    );

    // 同一张凭证按申报的 1KB 上传则成功——约束是「必须一致」，不是「一律拒绝」
    const exact = await fetch(created.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg' },
      body: jpegBytes(1024, 3),
    });
    expect(exact.ok).toBe(true);

    const confirmed = await http(app)
      .post(`/api/v1/media/${created.media.id}/confirm`)
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(201);
    expect(mediaBody(confirmed).status).toBe('READY');
    expect(mediaBody(confirmed).size).toBe(1024);
  });

  it('confirm 采纳对象的真实字节数，而不是库里的申报值', async () => {
    const merchant = await createMerchant(app, prisma);

    // 签名已经把「申报值 = 实际值」钉在存储层了，这里改库里那一列，
    // 模拟「申报值与真实对象不一致」的残留数据。若 confirm 只是把申报值
    // 原样写回，size 就会是 1 —— 「只信客户端说传完了」正是要挡掉的失效模式。
    const created = await issueUploadUrl(merchant.token, {
      filename: 'lie.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });
    expect(created.media.size).toBe(1024);

    await asTenant(merchant.tenantId, () =>
      prisma.media.updateMany({
        where: { id: created.media.id },
        data: { size: 1 },
      }),
    );

    const bytes = jpegBytes(1024, 1);
    const put = await fetch(created.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg' },
      body: bytes,
    });
    expect(put.ok).toBe(true);

    const confirmed = await http(app)
      .post(`/api/v1/media/${created.media.id}/confirm`)
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(201);

    expect(mediaBody(confirmed).size).toBe(1024);
  });

  it('媒体受租户隔离：B 看不见也改不动 A 的媒体', async () => {
    const a = await createMerchant(app, prisma);
    const b = await createMerchant(app, prisma);

    const created = await issueUploadUrl(a.token, {
      filename: 'a.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });

    // B 的媒体列表里看不到 A 的
    const bList = await http(app)
      .get('/api/v1/media')
      .set('authorization', `Bearer ${b.token}`)
      .expect(200);
    expect(mediaListBody(bList).items).toEqual([]);

    // B 确认不了 A 的媒体（404 而不是 400，否则跨租户探测就成立了）
    await http(app)
      .post(`/api/v1/media/${created.media.id}/confirm`)
      .set('authorization', `Bearer ${b.token}`)
      .expect(404);

    // B 也删不掉 A 的媒体
    await http(app)
      .delete(`/api/v1/media/${created.media.id}`)
      .set('authorization', `Bearer ${b.token}`)
      .expect(404);

    // 回 A 的视角确认一切如常
    await asTenant(a.tenantId, async () => {
      const stored = await prisma.media.findFirst({
        where: { id: created.media.id },
      });
      expect(stored?.deletedAt).toBeNull();
    });
  });

  it('删除媒体是软删除：列表里不再出现，详情也不再认它', async () => {
    const merchant = await createMerchant(app, prisma);

    const created = await issueUploadUrl(merchant.token, {
      filename: 'del.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });

    await http(app)
      .delete(`/api/v1/media/${created.media.id}`)
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(204);

    const list = await http(app)
      .get('/api/v1/media')
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(200);
    expect(mediaListBody(list).items.map((i) => i.id)).not.toContain(
      created.media.id,
    );

    // ⚠️ 只看列表不够：软删与物理删都能让列表少一条。
    // 必须查库确认记录**还在**，只是 deletedAt 被填上了。
    // 而且不能用 tenant 版 prisma 查——扩展会把 deletedAt: null 合并进 where，
    // 软删掉的那行本来就查不到，必须绕开扩展用原生 client 读。
    const raw = new PrismaClient({ adapter: createPrismaAdapter() });
    try {
      const rows = await raw.$queryRawUnsafe<Array<{ deletedAt: Date | null }>>(
        `SELECT "deletedAt" FROM media WHERE id = $1`,
        created.media.id,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].deletedAt).not.toBeNull();
    } finally {
      await raw.$disconnect();
    }
  });

  it('列表分页：pageSize 上限 100', async () => {
    const merchant = await createMerchant(app, prisma);

    for (let i = 0; i < 2; i += 1) {
      await issueUploadUrl(merchant.token, {
        filename: `p${i}.jpg`,
        mime: 'image/jpeg',
        size: 1024,
      });
    }

    const response = await http(app)
      .get('/api/v1/media?page=1&pageSize=9999')
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(200);

    expect(mediaListBody(response).pageSize).toBe(100);
    expect(mediaListBody(response).items).toHaveLength(2);
    expect(mediaListBody(response).total).toBe(2);
  });

  it('畸形分页参数不 500：page=abc、pageSize=0', async () => {
    const merchant = await createMerchant(app, prisma);
    const response = await http(app)
      .get('/api/v1/media?page=abc&pageSize=0')
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(200);

    const body = mediaListBody(response);
    // ⚠️ `page=abc` 解析失败落回 1；`pageSize=0` 被夹到下限 1
    //    （与订单列表等其它列表接口共用 `clampPagination` 的同一套规则）。
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(1);
    expect(body.items).toEqual([]);
  });

  it('mediaIds 重复时不 500，且去重后只建一条关联', async () => {
    const merchant = await createMerchant(app, prisma);

    // 造两张 READY 的媒体（直接落库，跳过真实上传）
    const [a, b] = await Promise.all(
      ['a.jpg', 'b.jpg'].map((filename, index) =>
        asTenant(merchant.tenantId, () =>
          prisma.media.create({
            data: {
              key: `t/dup-${index}-${Date.now()}.jpg`,
              url: `http://localhost:19000/ecommerce-media/t/${filename}`,
              mime: 'image/jpeg',
              size: 100,
              status: 'READY',
              uploadedBy: 'tester',
            } as never,
          }),
        ),
      ),
    );

    const created = await http(app)
      .post('/api/v1/catalog/products')
      .set('authorization', `Bearer ${merchant.token}`)
      .send({ name: '重复媒体商品', slug: `dup-media-${Date.now()}` })
      .expect(201);

    const productId = (created.body as { id: string }).id;

    // ⚠️ 带重复 id 的覆盖式替换不能撞唯一约束（那会是 500）
    await http(app)
      .put(`/api/v1/catalog/products/${productId}/media`)
      .set('authorization', `Bearer ${merchant.token}`)
      .send({ mediaIds: [b.id, a.id, b.id] })
      .expect(200);

    // ⚠️ 断言走**读接口**而不是写接口的响应体：
    //    `setMedia` 的响应体顺序与 sort 的对应关系存在既有缺陷
    //    （Task 7 范围外，另行报告），不能拿它当断言依据。
    const detail = await http(app)
      .get(`/api/v1/catalog/products/${productId}`)
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(200);

    const media = (
      detail.body as {
        media?: Array<{ mediaId: string; sort: number }>;
      }
    ).media;
    const rows = media ?? [];
    // 去重后两条。sort 按 id **最后出现**的位置编号
    // （A 最后在 1、B 最后在 2）——这是现有实现口径，不是按首次出现编号。
    const byId = new Map(rows.map((row) => [row.mediaId, row.sort]));
    expect(rows).toHaveLength(2);
    expect(byId.get(a.id)).toBe(1);
    expect(byId.get(b.id)).toBe(2);
  });

  it('不允许传 key / url / status / tenantId 等服务端维护的字段', async () => {
    const merchant = await createMerchant(app, prisma);

    await http(app)
      .post('/api/v1/media/upload-url')
      .set('authorization', `Bearer ${merchant.token}`)
      .send({
        filename: 'hack.jpg',
        mime: 'image/jpeg',
        size: 1024,
        key: '../other-tenant/secret.jpg',
      })
      .expect(400);

    await http(app)
      .post('/api/v1/media/upload-url')
      .set('authorization', `Bearer ${merchant.token}`)
      .send({
        filename: 'hack.jpg',
        mime: 'image/jpeg',
        size: 1024,
        status: 'READY',
      })
      .expect(400);

    await http(app)
      .post('/api/v1/media/upload-url')
      .set('authorization', `Bearer ${merchant.token}`)
      .send({
        filename: 'hack.jpg',
        mime: 'image/jpeg',
        size: 1024,
        tenantId: 'someone-else',
      })
      .expect(400);

    await asTenant(merchant.tenantId, async () => {
      expect(await prisma.media.count()).toBe(0);
    });
  });

  it('不带 token 的媒体请求被拒绝', async () => {
    await http(app).get('/api/v1/media').expect(401);
    await http(app)
      .post('/api/v1/media/upload-url')
      .send({ filename: 'a.jpg', mime: 'image/jpeg', size: 1024 })
      .expect(401);
  });

  it('孤儿清理跨租户：只把「对象确实不存在」的 PENDING 标为 ORPHANED', async () => {
    const a = await createMerchant(app, prisma);
    const b = await createMerchant(app, prisma);

    // A 造两条超过 24 小时的 PENDING：一条有对象、一条没有
    const withObject = await issueUploadUrl(a.token, {
      filename: 'stale.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });
    const withoutObject = await issueUploadUrl(a.token, {
      filename: 'never.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });

    // B 也造一条超过 24 小时、同样没有对象的 PENDING。
    // ⚠️ 这条是关键：如果 cleanupOrphans 没有切到 platform scope，
    // 沿用请求的租户上下文就只会清理一个租户，B 这条永远清不掉。
    const otherTenant = await issueUploadUrl(b.token, {
      filename: 'b-stale.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });

    // 只给 A 的第一条真的上传对象
    const put = await fetch(withObject.uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg' },
      body: jpegBytes(1024, 3),
    });
    expect(put.ok).toBe(true);

    // 把三条的创建时间往前拨 48 小时
    const staleAt = new Date(Date.now() - 48 * 3600 * 1000);
    await asTenant(a.tenantId, async () => {
      for (const id of [withObject.media.id, withoutObject.media.id]) {
        await prisma.media.updateMany({
          where: { id },
          data: { createdAt: staleAt },
        });
      }
    });
    await asTenant(b.tenantId, async () => {
      await prisma.media.updateMany({
        where: { id: otherTenant.media.id },
        data: { createdAt: staleAt },
      });
    });

    // 清完之后应当只剩两条真正的孤儿被标掉（A 的没上传那条 + B 的那条）
    const freshStale = await issueUploadUrl(a.token, {
      filename: 'fresh.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });

    const result = await mediaService.cleanupOrphans();
    expect(result.marked).toBe(2);

    await asTenant(a.tenantId, async () => {
      // 对象存在的「超时 PENDING」被补确认成 READY，而不是标成孤儿
      const uploaded = await prisma.media.findFirst({
        where: { id: withObject.media.id },
      });
      expect(uploaded?.status).toBe('READY');
      expect(uploaded?.size).toBe(1024);

      // 对象不存在的被标成 ORPHANED
      const orphan = await prisma.media.findFirst({
        where: { id: withoutObject.media.id },
      });
      expect(orphan?.status).toBe('ORPHANED');

      // ⚠️ 没超过 24 小时的新记录必须原样不动。
      // 少了这条断言，一个「把所有 PENDING 都标成孤儿」的错误实现也能绿。
      const fresh = await prisma.media.findFirst({
        where: { id: freshStale.media.id },
      });
      expect(fresh?.status).toBe('PENDING');
    });

    // B 的那条也被清了——跨租户生效的直接证据
    await asTenant(b.tenantId, async () => {
      const bMedia = await prisma.media.findFirst({
        where: { id: otherTenant.media.id },
      });
      expect(bMedia?.status).toBe('ORPHANED');
    });
  });

  it('孤儿清理只删对象、不删记录：记录仍在库里可查', async () => {
    const merchant = await createMerchant(app, prisma);

    const created = await issueUploadUrl(merchant.token, {
      filename: 'orphan.jpg',
      mime: 'image/jpeg',
      size: 1024,
    });

    const staleAt = new Date(Date.now() - 48 * 3600 * 1000);
    await asTenant(merchant.tenantId, async () => {
      await prisma.media.updateMany({
        where: { id: created.media.id },
        data: { createdAt: staleAt },
      });
    });

    await mediaService.cleanupOrphans();

    await asTenant(merchant.tenantId, async () => {
      const stored = await prisma.media.findFirst({
        where: { id: created.media.id },
      });
      expect(stored).not.toBeNull();
      expect(stored?.status).toBe('ORPHANED');
    });

    // 对象确实被删了：再 confirm 一次应当拿不到对象
    await http(app)
      .post(`/api/v1/media/${created.media.id}/confirm`)
      .set('authorization', `Bearer ${merchant.token}`)
      .expect(400);
  });
  // 审计 L1 修复后，presigned URL 的签名已经约束了 content-length，
  // 经签名 URL 造不出「申报 1KB、实传 6MB」的对象（见上面的存储层拒绝用例）。
  // 但 confirm 的第二道大小闸仍必须成立：历史遗留对象、或签名机制本身失效时，
  // 超限文件不能入库。这里用后端凭据直接把超限对象写进 bucket 来构造该场景。
  it('confirm 时复核大小：bucket 里已有的超大对象确认被拒', async () => {
    const merchant = await createMerchant(app, prisma);

    // 按 1KB 签发，但用后端凭据把 6MB 的对象直接写进 bucket（绕过签名）
    //
    // ⚠️ **用 `uploadBody()` 收敛类型**：supertest 的 `response.body` 是 `any`，
    // 直接访问 `.uploadUrl` / `.media.id` 会触发
    // `@typescript-eslint/no-unsafe-member-access`（值来自 `any`）。
    const signed = uploadBody(
      await http(app)
        .post('/api/v1/media/upload-url')
        .set('authorization', `Bearer ${merchant.token}`)
        .send({ filename: 'huge.jpg', mime: 'image/jpeg', size: 1024 })
        .expect(201),
    );

    const tooBig = jpegBytes(6 * 1024 * 1024, 7);
    await putObjectDirect(signed.media.key, tooBig, 'image/jpeg');

    // 确认时必须被拦下——不能因为「签发时申报的是 1KB」就放行
    const response = await http(app)
      .post(`/api/v1/media/${signed.media.id}/confirm`)
      .set('authorization', `Bearer ${merchant.token}`);

    expect(response.status).toBe(400);
    expect(String((response.body as { message?: string }).message)).toContain(
      '上限',
    );

    // 超限对象不能继续占着 bucket，记录也标成孤儿（不硬删）
    expect(await minio.statObject(signed.media.key)).toBeNull();
    await asTenant(merchant.tenantId, async () => {
      const stored = await prisma.media.findFirst({
        where: { id: signed.media.id },
      });
      expect(stored?.status).toBe('ORPHANED');
    });
  });
});
