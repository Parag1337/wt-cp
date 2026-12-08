import "dotenv/config";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { app } from "../src/app.js";
import { prisma } from "../src/config/prisma.js";

type ProductListBody = {
  success?: boolean;
  message?: string;
  products?: { id: number; name: string; category: string }[];
  total?: number;
  page?: number;
  pageSize?: number;
  totalPages?: number;
  categories?: string[];
};

const suffix = String(Date.now()).slice(-9);
const PREFIX = `Pagination Fixture ${suffix} `;
const CATEGORY = "Seeds";
const FIXTURE_COUNT = 110;

let server: ReturnType<typeof app.listen> | null = null;
let baseUrl = "";
const createdIds: number[] = [];

async function get(path: string): Promise<{ status: number; data: ProductListBody }> {
  const response = await fetch(`${baseUrl}${path}`);
  return {
    status: response.status,
    data: (await response.json().catch(() => ({}))) as ProductListBody,
  };
}

function names(body: ProductListBody): string[] {
  return (body.products ?? []).map((p) => p.name);
}

before(async () => {
  const httpServer = app.listen(0);
  server = httpServer;
  await new Promise<void>((resolve) => httpServer.once("listening", () => resolve()));
  baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

  // >100 rows so the old fixed `take: 100` window would have hidden the tail.
  await prisma.product.createMany({
    data: Array.from({ length: FIXTURE_COUNT }, (_, index) => ({
      name: `${PREFIX}${String(index).padStart(3, "0")}`,
      category: CATEGORY,
      description: `Deterministic pagination fixture ${index}.`,
      price: 10,
      available: true,
      stockQuantity: 1,
    })),
  });

  const rows = await prisma.product.findMany({
    where: { name: { startsWith: PREFIX } },
    select: { id: true },
  });
  assert.equal(rows.length, FIXTURE_COUNT);
  createdIds.push(...rows.map((row) => row.id));
});

after(async () => {
  await prisma.product.deleteMany({ where: { name: { startsWith: PREFIX } } });
  const httpServer = server;
  if (httpServer) {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
  await prisma.$disconnect();
});

test("default pagination returns page metadata alongside a bounded page", async () => {
  const { status, data } = await get(`/api/products?q=${encodeURIComponent(PREFIX)}`);
  assert.equal(status, 200);

  assert.equal(data.total, FIXTURE_COUNT);
  assert.equal(data.page, 1);
  assert.equal(data.pageSize, 24);
  assert.equal(data.totalPages, Math.ceil(FIXTURE_COUNT / 24));
  assert.equal(data.products?.length, 24);
  assert.equal(names(data)[0], `${PREFIX}000`);
  assert.ok(Array.isArray(data.categories));
});

test("products beyond the first 100 results are reachable by paging", async () => {
  const first = await get(
    `/api/products?q=${encodeURIComponent(PREFIX)}&page=1&pageSize=100`
  );
  assert.equal(first.status, 200);
  assert.equal(first.data.products?.length, 100);
  assert.equal(first.data.total, FIXTURE_COUNT);
  assert.equal(first.data.totalPages, 2);

  const second = await get(
    `/api/products?q=${encodeURIComponent(PREFIX)}&page=2&pageSize=100`
  );
  assert.equal(second.status, 200);
  assert.equal(second.data.products?.length, FIXTURE_COUNT - 100);

  // The final fixture lives only on page 2 — this is exactly what the previous
  // hard `take: 100` made unreachable.
  assert.ok(
    names(second.data).includes(`${PREFIX}${String(FIXTURE_COUNT - 1).padStart(3, "0")}`),
    "the last fixture must appear on page 2"
  );

  const pageOneIds = new Set((first.data.products ?? []).map((p) => p.id));
  const pageTwoIds = (second.data.products ?? []).map((p) => p.id);
  assert.equal(pageOneIds.size, 100);
  for (const id of pageTwoIds) {
    assert.ok(!pageOneIds.has(id), `product ${id} must not repeat across pages`);
  }

  const seen = new Set([...pageOneIds, ...pageTwoIds]);
  assert.equal(seen.size, FIXTURE_COUNT, "every fixture is reachable across pages");
});

test("consecutive pages do not overlap and filtering applies to paging", async () => {
  const page1 = await get(
    `/api/products?q=${encodeURIComponent(PREFIX)}&category=${CATEGORY}&page=1&pageSize=50`
  );
  const page2 = await get(
    `/api/products?q=${encodeURIComponent(PREFIX)}&category=${CATEGORY}&page=2&pageSize=50`
  );
  const page3 = await get(
    `/api/products?q=${encodeURIComponent(PREFIX)}&category=${CATEGORY}&page=3&pageSize=50`
  );

  for (const page of [page1, page2, page3]) {
    assert.equal(page.status, 200);
    assert.equal(page.data.total, FIXTURE_COUNT);
    assert.equal(page.data.totalPages, 3);
    assert.ok(page.data.products?.every((p) => p.category === CATEGORY));
  }
  assert.deepEqual(
    [page1.data.products?.length, page2.data.products?.length, page3.data.products?.length],
    [50, 50, 10]
  );

  const ids = [page1, page2, page3].flatMap((page) => (page.data.products ?? []).map((p) => p.id));
  assert.equal(new Set(ids).size, FIXTURE_COUNT);
});

test("a page past the end returns an empty list with a valid page count", async () => {
  const { status, data } = await get(
    `/api/products?q=${encodeURIComponent(PREFIX)}&page=99&pageSize=24`
  );
  assert.equal(status, 200);
  assert.deepEqual(data.products, []);
  assert.equal(data.total, FIXTURE_COUNT);
  assert.equal(data.page, 99);
  assert.equal(data.totalPages, Math.ceil(FIXTURE_COUNT / 24));
});

test("invalid pagination parameters are rejected, not silently ignored", async () => {
  const cases = [
    "page=0",
    "page=-1",
    "page=abc",
    "pageSize=0",
    "pageSize=101",
    "pageSize=abc",
  ];

  for (const query of cases) {
    const { status, data } = await get(
      `/api/products?q=${encodeURIComponent(PREFIX)}&${query}`
    );
    assert.equal(status, 400, `${query} should be a 400`);
    assert.equal(data.success, false);
    assert.ok(typeof data.message === "string" && data.message.length > 0);
  }

  // The maximum allowed page size is still accepted.
  const max = await get(`/api/products?q=${encodeURIComponent(PREFIX)}&pageSize=100`);
  assert.equal(max.status, 200);
  assert.equal(max.data.pageSize, 100);
});
