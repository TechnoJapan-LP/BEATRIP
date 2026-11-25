import { getKV } from "@/lib/store/kv";
import type { AirlineSale } from "@/lib/scrapers/types";
import type { DealHistoricalPrice } from "@/data/deal-schema";

/**
 * 実測運賃の観測ログ（append-only）
 *
 * TravelPayouts (Aviasales) の価格ウォッチは「実際の検索で得られた最安運賃」
 * という本物の観測値だが、従来は都度のセール表示に使うだけで捨てていた。
 * その結果サイトに出る「価格推移」は ROUTE_BASELINES からの合成値しか無く、
 * 実測を装う表示になっていた（景表法・E-E-A-T 両面で危険）。
 *
 * ここでは毎回のスキャンで観測した最安値を日次で1点だけ積む。十分に貯まった
 * 路線から順に、合成の推計を実測へ置き換える（getHistoricalPrices が優先）。
 *
 * 設計上の約束:
 *   - 観測していない値は絶対に作らない。埋めない。補間しない。
 *   - KV は必ずバッチ (mget/pipeline) で叩く。1回のスキャンで ~470 路線を扱うため、
 *     路線ごとに逐次 GET/SET すると 900回超の往復になり、cron が実行時間を
 *     超えて丸ごと失敗する (実際に発生: セール実績だけ貯まり価格実測が 0 のままだった)。
 *   - sample_count は「実際に観測した日数」。0 は実測なしを意味する（UI は
 *     これを見て「実測 / 推計」を出し分ける）。
 */

const KEY_PREFIX = "beatrip:price-obs:";
const INDEX_KEY = "beatrip:price-obs:index";

/** 保持期間。季節性を見るには 1 年 + 余白が要る */
const RETENTION_DAYS = 400;

/** 実測として「価格推移」を名乗るための最低条件 */
const MIN_OBSERVED_DAYS = 20;
const MIN_OBSERVED_MONTHS = 3;

/** 1観測 = ある日・ある路線・あるキャビンの最安値。キーを短くして KV 容量を節約 */
export type Observation = {
  /** 観測日 (YYYY-MM-DD, UTC) */
  d: string;
  /** その日観測した最安値 (円) */
  p: number;
  /** キャビン */
  c: "Economy" | "Business";
};

export function observationKey(originCode: string, destCode: string): string {
  return `${originCode}→${destCode}`;
}

function kvKey(routeKey: string): string {
  return `${KEY_PREFIX}${routeKey}`;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function isFresh(d: string, now: number): boolean {
  const t = new Date(`${d}T00:00:00Z`).getTime();
  if (!Number.isFinite(t)) return false;
  return now - t <= RETENTION_DAYS * 86400_000;
}

export async function loadObservations(routeKey: string): Promise<Observation[]> {
  const kv = getKV();
  if (!kv) return [];
  const raw = await kv.get<Observation[]>(kvKey(routeKey));
  return Array.isArray(raw) ? raw : [];
}

/** 複数路線をまとめて読む (mget = 1往復)。路線ごとの get を避けるため必須。 */
/**
 * 複数路線の観測列をまとめて読む。
 *
 * **null と空配列を区別する。** null は「キーが読めなかった/存在しない」、
 * 空配列は「読めたが中身が無い」。呼び出し側はこの差で上書きの可否を決める:
 * 既知路線 (index にいる) なのに null が返ったら読み取り失敗の疑いがあり、
 * そのまま書くと今日の1点で履歴を全消ししてしまう (書き込みは set の全件
 * 上書きのため)。実測運賃の時系列はこのサービスで最も価値のある資産なので、
 * 1日分を取りこぼす方が、まとめて失う可能性を残すよりましと判断する。
 */
async function loadObservationsBulk(
  routeKeys: string[]
): Promise<Map<string, Observation[] | null>> {
  const out = new Map<string, Observation[] | null>();
  const kv = getKV();
  if (!kv || routeKeys.length === 0) return out;

  const values = await kv.mget<(Observation[] | null)[]>(
    ...routeKeys.map(kvKey)
  );
  routeKeys.forEach((rk, i) => {
    const v = values[i];
    out.set(rk, Array.isArray(v) ? v : null);
  });
  return out;
}

/** 観測済み路線の一覧 */
export async function loadObservedRoutes(): Promise<string[]> {
  const kv = getKV();
  if (!kv) return [];
  const raw = await kv.get<string[]>(INDEX_KEY);
  return Array.isArray(raw) ? raw : [];
}

/**
 * 既存の観測列に、その日の観測をマージする (純粋関数)。
 *
 * - 保持期間外は落とす
 * - 同日・同キャビンが既にあれば「その日の最安」だけを残す (1日1点)
 * - 観測していない日は作らない
 */
export function mergeObservations(
  existing: Observation[],
  day: string,
  entries: { cabin: Observation["c"]; price: number }[],
  now: number = Date.now()
): { observations: Observation[]; added: number; changed: boolean } {
  const kept = existing.filter((o) => isFresh(o.d, now));
  let added = 0;
  // 保持期限切れの掃除も「変化」に数える (書き戻さないと古い点が残り続ける)
  let changed = kept.length !== existing.length;

  for (const { cabin, price } of entries) {
    const idx = kept.findIndex((o) => o.d === day && o.c === cabin);
    if (idx >= 0) {
      if (price < kept[idx].p) {
        kept[idx] = { d: day, p: price, c: cabin };
        changed = true;
      }
    } else {
      kept.push({ d: day, p: price, c: cabin });
      added++;
      changed = true;
    }
  }

  kept.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  return { observations: kept, added, changed };
}

/**
 * スキャン結果から観測を記録する。
 * 同じ日・同じ路線・同じキャビンは「その日の最安」に集約（1日1点）。
 *
 * @returns 記録した路線数と観測点数
 */
export async function recordPriceObservations(
  sales: AirlineSale[]
): Promise<{ routes: number; points: number }> {
  const kv = getKV();
  if (!kv) return { routes: 0, points: 0 };

  const day = today();
  const now = Date.now();

  // 今回のスキャンで観測した「路線+キャビン」ごとの最安値
  const cheapest = new Map<string, { routeKey: string; cabin: Observation["c"]; price: number }>();
  for (const sale of sales) {
    for (const r of sale.routes) {
      if (!Number.isFinite(r.price) || r.price <= 0) continue;
      const cabin: Observation["c"] = /business/i.test(r.cabin ?? "")
        ? "Business"
        : "Economy";
      const rk = observationKey(r.originCode, r.destinationCode);
      const k = `${rk}|${cabin}`;
      const prev = cheapest.get(k);
      if (!prev || r.price < prev.price) {
        cheapest.set(k, { routeKey: rk, cabin, price: r.price });
      }
    }
  }
  if (cheapest.size === 0) return { routes: 0, points: 0 };

  // 路線ごとにまとめて 1 回だけ読み書きする
  const byRoute = new Map<string, { cabin: Observation["c"]; price: number }[]>();
  for (const { routeKey, cabin, price } of cheapest.values()) {
    const arr = byRoute.get(routeKey) ?? [];
    arr.push({ cabin, price });
    byRoute.set(routeKey, arr);
  }

  const index = new Set(await loadObservedRoutes());
  let points = 0;

  // 読みは mget で1往復
  const routeKeys = [...byRoute.keys()];
  const existingMap = await loadObservationsBulk(routeKeys);

  // 書きは pipeline で1往復にまとめる
  const pipe = kv.pipeline();
  let written = 0;
  let skipped = 0;
  for (const [routeKey, entries] of byRoute) {
    const existing = existingMap.get(routeKey);

    // 既知路線 (index にいる) なのに読めなかった = 読み取り失敗の疑い。
    // 書き込みは set の全件上書きなので、ここで空から作り直すと過去の
    // 観測が丸ごと消える。1日分を諦めて次回に回す方が損失が小さい。
    // 未知路線の null は「まだ無い」が正しいので通常どおり新規作成する。
    if (existing == null && index.has(routeKey)) {
      skipped++;
      continue;
    }

    const merged = mergeObservations(existing ?? [], day, entries, now);
    points += merged.added;
    index.add(routeKey);
    written++;
    // 観測は1日1点 (その日の最安値) なので、同じ日の2回目以降の多くは変化が無い。
    // 変化が無い路線まで毎回書き戻すと通信量が倍になる。Upstash 無料枠は
    // 月間通信量 10GB で、2026-11 にこれを超えてデータベースが停止した
    if (merged.changed) pipe.set(kvKey(routeKey), merged.observations);
  }
  pipe.set(INDEX_KEY, Array.from(index));
  await pipe.exec();

  if (skipped > 0) {
    // 静かに握りつぶさない。継続的に出るなら KV 側の異常を疑う手掛かりになる。
    console.warn(
      `[price-obs] ${skipped}路線を書き込みスキップ (既知路線なのに既存データを読めず、` +
        `上書きすると履歴が消えるため)。書き込み ${written}路線。`
    );
  }

  return { routes: written, points };
}

/**
 * 実測から月次の価格履歴を作る。
 *
 * 実測が薄いうちは null を返す（呼び出し側は推計にフォールバックし、UI は
 * 「推計」と明示する）。観測していない月は埋めない — 存在しない月は返さない。
 */
export async function getObservedMonthly(
  routeKey: string
): Promise<DealHistoricalPrice[] | null> {
  return aggregateMonthly(routeKey, await loadObservations(routeKey));
}

/**
 * 観測列から月次履歴を作る (純粋関数)。
 * 実測が薄ければ null。観測していない月は埋めない。
 */
export function aggregateMonthly(
  routeKey: string,
  all: Observation[]
): DealHistoricalPrice[] | null {
  const obs = all.filter((o) => o.c === "Economy");
  if (obs.length < MIN_OBSERVED_DAYS) return null;

  const byMonth = new Map<string, number[]>();
  for (const o of obs) {
    const [y, m] = o.d.split("-");
    const k = `${y}-${m}`;
    const arr = byMonth.get(k) ?? [];
    arr.push(o.p);
    byMonth.set(k, arr);
  }
  if (byMonth.size < MIN_OBSERVED_MONTHS) return null;

  const out: DealHistoricalPrice[] = [];
  for (const [k, prices] of byMonth) {
    const [y, m] = k.split("-").map(Number);
    out.push({
      deal_id: `observed-${routeKey}-${k}`,
      route_key: routeKey,
      month: m,
      year: y,
      avg_price: Math.round(prices.reduce((a, b) => a + b, 0) / prices.length),
      min_price: Math.min(...prices),
      // 実際に観測した日数。これが >0 であることが「実測」の証拠になる
      sample_count: prices.length,
    });
  }
  return out.sort((a, b) => a.year - b.year || a.month - b.month);
}

/** 管理・診断用 */
export async function getObservationStats(): Promise<{
  routes: number;
  points: number;
  routesReadyForReal: number;
}> {
  const routes = await loadObservedRoutes();
  // 路線ごとに get すると health を叩くたびに数百往復する。mget で1往復にする。
  const map = await loadObservationsBulk(routes);
  let points = 0;
  let ready = 0;
  for (const rk of routes) {
    const obs = map.get(rk) ?? [];
    points += obs.length;
    if (aggregateMonthly(rk, obs) !== null) ready++;
  }
  return { routes: routes.length, points, routesReadyForReal: ready };
}
