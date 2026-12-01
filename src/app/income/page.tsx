import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { Suspense } from "react";
import { type ChartSeries, IncomeChart } from "@/components/income/income-chart";
import { SignInButton } from "@/components/sign-in-button";
import { getViewer } from "@/lib/auth/viewer";
import { corporationLogoUrl, entityNames, portraitUrl } from "@/lib/eve/names";
import { type DataCell, DataTable } from "@/components/data-table/data-table";
import { formatBucket, formatIsk, formatIskExact, formatPlain } from "@/lib/income/format";
import {
  type Bucket,
  type Filters,
  GROUPINGS,
  incomeReport,
  parseFilters,
  RANGES,
  type Range,
  topSystems,
  trackedCharacters,
} from "@/lib/income/report";
import { type Expense, EXPENSE_LABELS, EXPENSES, RATTING, type Source, SOURCE_LABELS, SOURCES } from "@/lib/income/sources";
import { corpWalletChecks, type CorpWallet, readableCorpWallets } from "@/lib/income/corp";
import { syncStaleIncome } from "@/lib/income/sync";
import { bucketEnd } from "@/lib/trade/report";
import { deleteHistory } from "./actions";
import { OpenOrders } from "./orders";
import { Chip, eveTime, HiddenFilters, hrefWith, OTHER_COLOR, PALETTE, Tile } from "./shared";
import { Trading } from "./trading";

export const metadata: Metadata = { title: "Personal income" };

// Sources take the slots in their fixed order, so a source keeps its colour whatever else is filtered out.
const SOURCE_COLORS = Object.fromEntries(SOURCES.map((s, i) => [s, PALETTE[i]])) as Record<Source, string>;
// Expenses take the two slots left, taxes (the larger, nearest the zero line) in the one that stays
// apart from the blue of bounties above the line.
const EXPENSE_COLORS: Record<Expense, string> = { taxes: PALETTE[7], fees: PALETTE[6] };

const RANGE_LABELS: Record<Range, string> = { "7d": "7 days", "30d": "30 days", "90d": "90 days", "1y": "1 year", all: "All" };

export default function IncomePage({ searchParams }: PageProps<"/income">) {
  return (
    // Wide tables (trades, holdings, open orders) use the whole screen; notes stay at reading width.
    <div className="breakout space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Personal income</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted">
          What came into your characters&apos; wallets, in EVE time (UTC): bounties and ESS payouts, mission rewards,
          market and contract sales, and other rewards. Corporation wallets your characters can read in game join in
          when a character allows <em>Corp wallet</em>. ISK moved between characters is not income and is left out. EVE
          keeps 30 days of wallet journal, so history reaches 30 days back from when a character started tracking and
          grows from there.
        </p>
      </div>
      <Suspense fallback={<p className="text-muted">Reading wallets…</p>}>
        <Income searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

type Params = Awaited<PageProps<"/income">["searchParams"]>;

/** The sources a filter shows: the ones picked, or all of them when none are. */
const shownSources = (filters: Filters): readonly Source[] => (filters.sources.length > 0 ? filters.sources : SOURCES);

/**
 * Clicking a source while every source shows narrows to it; after that, clicks add and remove.
 * Removing the last one, or adding the last missing one, is back to every source.
 */
function toggleSource(current: Source[], source: Source): Source[] {
  if (current.length === 0) return [source];
  const next = current.includes(source) ? current.filter((s) => s !== source) : [...current, source];
  return next.length === SOURCES.length ? [] : SOURCES.filter((s) => next.includes(s));
}




async function Income({ searchParams }: { searchParams: Promise<Params> }) {
  const viewer = await getViewer();
  if (!viewer) return <SignInButton returnTo="/income" />;
  // Brings stale characters up to date before reading: at most one journal read per character per hour.
  await syncStaleIncome(viewer.userId);

  const all = await trackedCharacters(viewer.userId);
  const relevant = all.filter((c) => c.tracking || c.entries > 0);
  if (relevant.length === 0) {
    return (
      <div className="max-w-2xl space-y-3 rounded border border-border bg-surface p-4 text-sm">
        <p>None of your characters track income yet.</p>
        <p className="text-muted">
          On <Link href="/characters" className="text-accent hover:underline">Characters</Link>, choose{" "}
          <em>Allow income tracker</em> for each character you want to follow. It asks EVE for read access to that
          character&apos;s wallet; only income, the taxes and fees on it and the character&apos;s market trades are kept,
          and only you can see them.
        </p>
      </div>
    );
  }

  const [wallets, checks] = await Promise.all([readableCorpWallets(viewer.userId), corpWalletChecks(viewer.userId)]);
  const corpNames = await entityNames([...wallets.map((w) => w.corporationId), ...[...checks.values()].map((c) => c.corporationId)]);
  const corpName = (id: number) => corpNames[id] ?? `Corporation ${id}`;
  // Corporation wallets are owners of their own beside the characters: in the filter, the chart and the tables.
  const owners: Owner[] = [
    ...relevant.map((c) => ({ id: c.id, name: c.name, corp: false })),
    ...wallets.map((w) => ({ id: w.corporationId, name: `${corpName(w.corporationId)} (corp)`, corp: true })),
  ];
  const parsed = parseFilters(await searchParams);
  const own = new Set(owners.map((o) => o.id));
  const filters: Filters = { ...parsed, characterIds: parsed.characterIds.filter((id) => own.has(id)) };
  const shownCorps = filters.corp
    ? wallets.map((w) => w.corporationId).filter((id) => filters.characterIds.length === 0 || filters.characterIds.includes(id))
    : [];
  const report = await incomeReport(viewer.userId, filters, undefined, shownCorps);
  // A bucket from another range or grouping (an old link) looks into nothing.
  const selected = report.buckets.find((bucket) => bucket.key === filters.at) ?? null;
  filters.at = selected?.key ?? null;
  const systems = await topSystems(viewer.userId, filters, report.from);
  const selectedEnd = selected ? [bucketEnd(selected.key, filters.grouping), report.to].sort()[0] : null;
  const bucketSystems = selected ? await topSystems(viewer.userId, filters, selected.key, 5, selectedEnd!) : [];
  const systemNames = await entityNames([...systems, ...bucketSystems].map((s) => s.solarSystemId));

  // Colour follows the character, by its place in the profile, so filtering never repaints anyone.
  const byId = new Map(owners.map((o) => [o.id, o]));
  const slotOf = new Map(owners.map((o, i) => [o.id, i]));
  const folds = owners.length > PALETTE.length;
  const colorOf = (id: number) => {
    const slot = slotOf.get(id) ?? Infinity;
    return folds && slot >= PALETTE.length - 1 ? OTHER_COLOR : (PALETTE[slot] ?? OTHER_COLOR);
  };

  const shown = report.characters.map((c) => c.characterId).sort((a, b) => (slotOf.get(a) ?? 0) - (slotOf.get(b) ?? 0));
  let series: ChartSeries[];
  let values: (bucket: (typeof report.buckets)[number]) => number[];
  const { totals } = report;
  // Sources with income in view; the rest would only add empty legend entries and table columns.
  const earning = shownSources(filters).filter((s) => totals.bySource[s] > 0);
  const spent = filters.expenses && totals.expenses > 0;
  if (filters.stack === "source") {
    const sources = earning.length > 0 ? earning : shownSources(filters);
    const charges = spent ? EXPENSES.filter((e) => totals.byExpense[e] > 0) : [];
    series = [
      ...sources.map((s) => ({ id: s, label: SOURCE_LABELS[s], color: SOURCE_COLORS[s] })),
      ...charges.map((e) => ({ id: e, label: EXPENSE_LABELS[e], color: EXPENSE_COLORS[e], expense: true })),
    ];
    values = (bucket) => [...sources.map((s) => bucket.bySource[s]), ...charges.map((e) => bucket.byExpense[e])];
  } else {
    const named = shown.filter((id) => colorOf(id) !== OTHER_COLOR);
    const others = shown.filter((id) => colorOf(id) === OTHER_COLOR);
    const characterSeries = (expense: boolean) => [
      ...named.map((id) => ({ id: `${expense ? "x" : ""}${id}`, label: byId.get(id)?.name ?? String(id), color: colorOf(id), expense })),
      ...(others.length > 0
        ? [{ id: expense ? "xother" : "other", label: `${others.length} other${others.length === 1 ? "" : "s"}`, color: OTHER_COLOR, expense }]
        : []),
    ];
    // Below the line, each character's expenses in its own colour.
    const characterValues = (perCharacter: Record<number, number>) => [
      ...named.map((id) => perCharacter[id] ?? 0),
      ...(others.length > 0 ? [others.reduce((sum, id) => sum + (perCharacter[id] ?? 0), 0)] : []),
    ];
    series = [...characterSeries(false), ...(spent ? characterSeries(true) : [])];
    values = (bucket) => [...characterValues(bucket.byCharacter), ...(spent ? characterValues(bucket.expensesByCharacter) : [])];
  }
  const chartBuckets = report.buckets.map((bucket) => ({ key: bucket.key, values: values(bucket) }));
  const net = totals.amount - totals.expenses;
  const charges = Object.entries(totals.byCharge).sort(([, a], [, b]) => b - a);
  const ratting = earning.includes("bounties");
  // Trade performance belongs with market income: shown whenever market sales are in the filter.
  const trading = shownSources(filters).includes("market");
  const historyStart = relevant
    .map((c) => c.historyFrom)
    .filter((d): d is Date => d !== null)
    .sort((a, b) => a.getTime() - b.getTime())[0];

  return (
    <div className="space-y-6">
      <FilterBar filters={filters} owners={owners} colorOf={colorOf} />

      {filters.expenses ? (
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Tile label="Income before tax" value={formatIsk(totals.amount)} detail={`${report.from} to ${report.to}`} />
          <Tile
            label="Taxes and fees"
            value={formatIsk(totals.expenses)}
            detail={totals.amount > 0 ? `${((totals.expenses / totals.amount) * 100).toFixed(1)}% of income` : "no income in range"}
          />
          <Tile label="Net income" value={formatIsk(net)} detail="what the wallets kept" />
          <Tile
            label="Net per active day"
            value={totals.activeDays ? formatIsk(net / totals.activeDays) : "–"}
            detail={`${totals.activeDays} day${totals.activeDays === 1 ? "" : "s"} with income`}
          />
        </dl>
      ) : (
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Tile label="Total income" value={formatIsk(totals.amount)} detail={`${report.from} to ${report.to}`} />
          <Tile
            label="Per active day"
            value={totals.activeDays ? formatIsk(totals.amount / totals.activeDays) : "–"}
            detail={`${totals.activeDays} day${totals.activeDays === 1 ? "" : "s"} with income`}
          />
          <Tile
            label="Best day"
            value={totals.bestDay ? formatIsk(totals.bestDay.amount) : "–"}
            detail={totals.bestDay ? formatBucket(totals.bestDay.day, "day") : "no income in range"}
          />
          <Tile
            label="Corporation tax paid"
            value={formatIsk(totals.tax)}
            detail={totals.taxedGross > 0 ? `${((totals.tax / totals.taxedGross) * 100).toFixed(1)}% of taxed payouts` : "none withheld"}
          />
        </dl>
      )}

      <section className="space-y-3 rounded border border-border bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-medium">
            {filters.expenses ? "Income and expenses" : "Income"} per {filters.grouping}
            {filters.sources.length > 0 && <span className="text-muted"> · {filters.sources.map((s) => SOURCE_LABELS[s]).join(", ")}</span>}
          </h2>
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
            <Chip href={hrefWith(filters, { expenses: !filters.expenses })} active={filters.expenses}>
              {filters.expenses ? "✓ " : ""}Taxes &amp; fees
            </Chip>
            <span className="mx-1 h-5 w-px bg-border" aria-hidden />
            Stack by
            <Chip href={hrefWith(filters, { stack: "character" })} active={filters.stack === "character"}>
              Character
            </Chip>
            <Chip href={hrefWith(filters, { stack: "source" })} active={filters.stack === "source"}>
              Source
            </Chip>
          </div>
        </div>
        {(series.length > 1 || spent) && (
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {/* By character, the same colours repeat below the line: list each character once. */}
            {series
              .filter((s) => filters.stack === "source" || !s.expense)
              .map((s) => (
                <li key={s.id} className="flex items-center gap-1.5">
                  <span className="inline-block size-2.5 rounded-sm" style={{ background: s.color }} />
                  {s.label}
                </li>
              ))}
            {spent && <li className="text-muted">Below the line: {filters.stack === "source" ? "expenses" : "each character's taxes and fees"}</li>}
          </ul>
        )}
        {totals.amount > 0 ? (
          <IncomeChart
            buckets={chartBuckets}
            series={series}
            grouping={filters.grouping}
            selected={filters.at}
            hrefs={chartBuckets.map((bucket) => hrefWith(filters, { at: bucket.key === filters.at ? null : bucket.key }))}
          />
        ) : (
          <p className="py-16 text-center text-sm text-muted">No income in this range.</p>
        )}
        {(earning.includes("market") || earning.includes("contracts")) && (
          <p className="max-w-5xl text-xs text-muted">
            {filters.expenses
              ? "Market and contract sales are what buyers paid, with sales tax and broker fees below the line. What you bought is not subtracted, so net market income is turnover after fees, not profit."
              : "Market and contract sales are what buyers paid: sales tax, broker fees and your own purchases are not subtracted, so they show turnover rather than profit."}
          </p>
        )}
        {historyStart && report.from < historyStart.toISOString().slice(0, 10) && (
          <p className="max-w-5xl text-xs text-muted">
            History starts {historyStart.toISOString().slice(0, 10)}: 30 days before the first character began tracking.
          </p>
        )}
        <details className="text-sm">
          <summary className="cursor-pointer text-muted hover:text-foreground">Data table</summary>
          <div className="mt-2">
            <DataTable
              id="income-buckets"
              maxHeight="max-h-80"
              searchPlaceholder="Search periods"
              columns={[
                { key: "period", label: filters.grouping === "week" ? "Week of" : filters.grouping === "month" ? "Month" : "Day", left: true, firstDir: -1 },
                ...series.map((s) => ({ key: `s:${s.id}`, label: `${s.label}${s.expense && filters.stack === "character" ? " (expenses)" : ""}` })),
                { key: "total", label: spent ? "Net" : "Total" },
              ]}
              rows={chartBuckets.map((bucket) => {
                const total = bucket.values.reduce((sum, value, i) => sum + (series[i].expense ? -value : value), 0);
                return {
                  key: bucket.key,
                  cells: {
                    period: { node: bucket.key, sort: bucket.key, copy: bucket.key },
                    ...Object.fromEntries(
                      bucket.values.map((value, i) => {
                        const signed = series[i].expense ? -value : value;
                        return [`s:${series[i].id}`, { node: value ? formatIsk(signed) : "–", sort: value ? signed : null, copy: value ? formatPlain(signed) : null, title: value ? formatIskExact(signed) : undefined }];
                      }),
                    ),
                    total: { node: formatIsk(total), sort: total, copy: formatPlain(total), title: formatIskExact(total) },
                  },
                };
              })}
            />
          </div>
        </details>
      </section>

      {selected && (
        <BucketBreakdown
          bucket={selected}
          filters={filters}
          names={Object.fromEntries(owners.map((o) => [o.id, o.name]))}
          colorOf={colorOf}
          systems={bucketSystems.map((s) => ({ ...s, name: systemNames[s.solarSystemId] ?? `System ${s.solarSystemId}` }))}
          trading={trading}
        />
      )}

      <section className="space-y-3">
        <h2 className="font-medium">{wallets.length > 0 ? "Per character and corp wallet" : "Per character"}</h2>
        <DataTable
          id="income-characters"
          searchPlaceholder="Search characters"
          empty="No income from the selected characters in this range."
          defaultSort={{ key: "amount", dir: -1 }}
          columns={[
            { key: "character", label: "Character", left: true },
            { key: "amount", label: filters.expenses ? "Income" : "Total" },
            { key: "share", label: "Share" },
            ...(filters.expenses
              ? [
                  { key: "expenses", label: "Taxes & fees" },
                  { key: "net", label: "Net" },
                ]
              : []),
            ...earning.map((s) => ({ key: `src:${s}`, label: SOURCE_LABELS[s] })),
            { key: "activeDays", label: "Active days" },
            { key: "perDay", label: "Per active day" },
            ...(ratting
              ? [
                  {
                    key: "bountyHour",
                    label: "Bounties / hour*",
                    title: "Estimated from bounty payouts: bounties pay every 20 minutes while ratting, so hours with a payout approximate time spent",
                  },
                ]
              : []),
            { key: "bestDay", label: "Best day" },
          ]}
          rows={report.characters.map((c) => {
            const name = byId.get(c.characterId)?.name ?? String(c.characterId);
            const isk = (amount: number | null, extra: Partial<DataCell> = {}): DataCell =>
              amount === null || amount === 0
                ? { node: "–", sort: null }
                : { node: formatIsk(amount), sort: amount, copy: formatPlain(amount), title: formatIskExact(amount), ...extra };
            const perDay = c.activeDays ? c.amount / c.activeDays : null;
            const perHour = c.bountyHours ? c.bySource.bounties / c.bountyHours : null;
            return {
              key: c.characterId,
              cells: {
                character: {
                  node: (
                    <Link
                      href={hrefWith(filters, { characterIds: [c.characterId] })}
                      scroll={false}
                      className="inline-flex items-center gap-2 hover:text-accent"
                      title="Show only this character"
                    >
                      <span className="inline-block size-2.5 shrink-0 rounded-sm" style={{ background: colorOf(c.characterId) }} />
                      <Image
                        src={byId.get(c.characterId)?.corp ? corporationLogoUrl(c.characterId) : portraitUrl(c.characterId, 32)}
                        alt=""
                        width={20}
                        height={20}
                        unoptimized
                        className="shrink-0 rounded"
                      />
                      {name}
                    </Link>
                  ),
                  sort: name,
                  copy: name,
                },
                amount: isk(c.amount, { className: "font-medium" }),
                share: totals.amount > 0 ? { node: `${((c.amount / totals.amount) * 100).toFixed(0)}%`, sort: c.amount / totals.amount, copy: ((c.amount / totals.amount) * 100).toFixed(1) } : { node: "–" },
                expenses: isk(c.expenses ? -c.expenses : null),
                net: isk(c.amount - c.expenses, { className: "font-medium" }),
                ...Object.fromEntries(earning.map((s) => [`src:${s}`, isk(c.bySource[s] || null)])),
                activeDays: { node: c.activeDays, sort: c.activeDays, copy: String(c.activeDays) },
                perDay: isk(perDay),
                bountyHour: isk(perHour),
                bestDay: c.bestDay
                  ? { node: `${formatIsk(c.bestDay.amount)} · ${formatBucket(c.bestDay.day, "day")}`, sort: c.bestDay.amount, copy: formatPlain(c.bestDay.amount), search: c.bestDay.day }
                  : { node: "–" },
              },
            };
          })}
        />
        {ratting && (
          <p className="max-w-5xl text-xs text-muted">
            * Bounties pay out every 20 minutes while you rat, so hours with at least one payout approximate time spent
            ratting. Only bounties count towards the hourly rate.
          </p>
        )}
      </section>

      {trading && <Trading userId={viewer.userId} filters={filters} from={report.from} to={report.to} corporationIds={shownCorps} />}

      <section id="orders" className="scroll-mt-4 space-y-3">
        <h2 className="font-medium">Open market orders</h2>
        <Suspense fallback={<p className="text-sm text-muted">Reading orders and their markets…</p>}>
          <OpenOrders userId={viewer.userId} characterIds={filters.characterIds} colorOf={colorOf} />
        </Suspense>
      </section>

      {spent && (
        <section className="space-y-3">
          <h2 className="font-medium">Taxes and fees</h2>
          <ul className="divide-y divide-border rounded border border-border bg-surface text-sm">
            {charges.map(([label, amount]) => (
              <li key={label} className="flex items-center gap-3 p-2">
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {totals.amount > 0 && <span className="text-xs text-muted">{((amount / totals.amount) * 100).toFixed(1)}% of income</span>}
                <span className="w-20 text-right font-medium tabular-nums" title={formatIskExact(amount)}>
                  {formatIsk(amount)}
                </span>
              </li>
            ))}
          </ul>
          <p className="max-w-5xl text-xs text-muted">
            Corporation tax is withheld from bounties, missions and rewards before they reach the wallet. Broker fees
            are charged when an order is placed or changed, whether or not it sells. Industry and planetary costs are
            not tracked.
          </p>
        </section>
      )}

      {systems.length > 0 && (
        <section className="space-y-3">
          <h2 className="font-medium">Top ratting systems</h2>
          <ol className="divide-y divide-border rounded border border-border bg-surface text-sm">
            {systems.map((s) => (
              <li key={s.solarSystemId} className="flex items-center gap-3 p-2">
                <span className="min-w-0 flex-1 truncate">{systemNames[s.solarSystemId] ?? `System ${s.solarSystemId}`}</span>
                <span className="text-xs text-muted">
                  {s.characters} character{s.characters === 1 ? "" : "s"}
                </span>
                <span className="w-20 text-right font-medium tabular-nums">{formatIsk(s.amount)}</span>
              </li>
            ))}
          </ol>
          <p className="max-w-5xl text-xs text-muted">Bounties only: other income does not say where it was earned.</p>
        </section>
      )}

      <section className="space-y-3">
        <h2 className="font-medium">Tracking</h2>
        <ul className="divide-y divide-border rounded border border-border bg-surface text-sm">
          {relevant.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3">
              <span className="min-w-40 flex-1 font-medium">{c.name}</span>
              <span className="text-xs">
                {c.error ? (
                  <span className="text-amber-400">{c.error}</span>
                ) : !c.tracking ? (
                  <span className="text-muted">Not tracking; history kept</span>
                ) : c.syncedAt ? (
                  <span className="text-muted">Updated {eveTime(c.syncedAt)}</span>
                ) : (
                  <span className="text-muted">Waiting for first update</span>
                )}
              </span>
              {c.historyFrom && <span className="text-xs text-muted">History from {c.historyFrom.toISOString().slice(0, 10)}</span>}
              {checks.get(c.id)?.allowed === false && (
                <span className="text-xs text-muted" title="Accountant, Junior Accountant or Director reads the corporation's wallets">
                  No wallet role in {corpName(checks.get(c.id)!.corporationId)}
                </span>
              )}
              {c.entries > 0 && (
                <details className="text-xs">
                  <summary className="cursor-pointer text-muted hover:text-red-300">Delete history…</summary>
                  <form action={deleteHistory.bind(null, c.id)} className="mt-2 flex items-center gap-2">
                    <span className="text-muted">
                      {c.entries} journal line{c.entries === 1 ? "" : "s"}
                      {c.tracking ? "; the last 30 days come back on the next update" : ""}.
                    </span>
                    <button className="rounded border border-border px-2 py-1 text-red-300 hover:border-red-400">Delete</button>
                  </form>
                </details>
              )}
            </li>
          ))}
          {wallets.map((w) => (
            <CorpWalletLine key={w.corporationId} wallet={w} name={corpName(w.corporationId)} via={w.characterIds.map((id) => byId.get(id)?.name ?? String(id))} />
          ))}
        </ul>
        <p className="max-w-5xl text-xs text-muted">
          Updated when you open this page (at most hourly, as EVE refreshes wallet data hourly) and once a day for every
          tracking character. Turn tracking on or off on <Link href="/characters" className="text-accent hover:underline">Characters</Link>.
          A corporation wallet shows while one of your characters is in that corporation, allows <em>Corp wallet</em>
          and holds a role that reads its wallets in game (Accountant, Junior Accountant or Director); its history is
          deleted once no Drydock user&apos;s character can read it.
        </p>
      </section>
    </div>
  );
}


/** A wallet the page shows: a character's, or a corporation's that one of the profile's characters reads. */
type Owner = { id: number; name: string; corp: boolean };

function CorpWalletLine({ wallet, name, via }: { wallet: CorpWallet; name: string; via: string[] }) {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3">
      <span className="flex min-w-40 flex-1 items-center gap-2 font-medium">
        <Image src={corporationLogoUrl(wallet.corporationId)} alt="" width={20} height={20} unoptimized className="rounded" />
        {name} <span className="text-xs font-normal text-muted">corp wallet, through {via.join(", ")}</span>
      </span>
      <span className="text-xs">
        {wallet.error ? (
          <span className="text-amber-400">{wallet.error}</span>
        ) : wallet.syncedAt ? (
          <span className="text-muted">Updated {eveTime(wallet.syncedAt)}</span>
        ) : (
          <span className="text-muted">Waiting for first update</span>
        )}
      </span>
      {wallet.historyFrom && <span className="text-xs text-muted">History from {wallet.historyFrom.toISOString().slice(0, 10)}</span>}
    </li>
  );
}

/**
 * Range, grouping and sources are links; characters are a plain GET form, so every filter works
 * without JavaScript and every view has its own URL.
 */
function FilterBar({
  filters,
  owners,
  colorOf,
}: {
  filters: Filters;
  owners: Owner[];
  colorOf: (id: number) => string;
}) {
  const corps = owners.some((o) => o.corp);
  const selected = (id: number) => filters.characterIds.length === 0 || filters.characterIds.includes(id);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {(Object.keys(RANGES) as Range[]).map((range) => (
            <Chip key={range} href={hrefWith(filters, { range })} active={filters.range === range}>
              {RANGE_LABELS[range]}
            </Chip>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm text-muted">By</span>
          {GROUPINGS.map((grouping) => (
            <Chip key={grouping} href={hrefWith(filters, { grouping })} active={filters.grouping === grouping}>
              {grouping}
            </Chip>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip href={hrefWith(filters, { sources: [] })} active={filters.sources.length === 0}>
          All income
        </Chip>
        <Chip
          href={hrefWith(filters, { sources: [...RATTING] })}
          active={filters.sources.length === RATTING.length && RATTING.every((s) => filters.sources.includes(s))}
        >
          Ratting
        </Chip>
        <span className="mx-1 h-5 w-px bg-border" aria-hidden />
        {SOURCES.map((source) => (
          <Chip
            key={source}
            href={hrefWith(filters, { sources: toggleSource(filters.sources, source) })}
            active={filters.sources.includes(source)}
            swatch={filters.stack === "source" ? SOURCE_COLORS[source] : undefined}
          >
            {SOURCE_LABELS[source]}
          </Chip>
        ))}
        {corps && (
          <>
            <span className="mx-1 h-5 w-px bg-border" aria-hidden />
            <Chip href={hrefWith(filters, { corp: !filters.corp })} active={filters.corp}>
              {filters.corp ? "✓ " : ""}Corp wallets
            </Chip>
          </>
        )}
      </div>
      {owners.length > 1 && (
        <form className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <HiddenFilters filters={filters} />
          {owners
            .filter((o) => !o.corp || filters.corp)
            .map((o) => (
              <label key={o.id} className="flex items-center gap-1.5">
                <input type="checkbox" name="c" value={o.id} defaultChecked={selected(o.id)} className="accent-[var(--accent)]" />
                {filters.stack === "character" && <span className="inline-block size-2.5 rounded-sm" style={{ background: colorOf(o.id) }} />}
                {o.name}
              </label>
            ))}
          <button className="rounded border border-border px-3 py-1 hover:border-accent">Apply</button>
          {filters.characterIds.length > 0 && (
            <Link href={hrefWith(filters, { characterIds: [] })} scroll={false} className="text-muted hover:text-foreground">
              All characters
            </Link>
          )}
        </form>
      )}
    </div>
  );
}

/** One chart column looked into: where its income came from, by source and by character, and where bounties were earned. */
function BucketBreakdown({
  bucket,
  filters,
  names,
  colorOf,
  systems,
  trading,
}: {
  bucket: Bucket;
  filters: Filters;
  names: Record<number, string>;
  colorOf: (id: number) => string;
  systems: { solarSystemId: number; name: string; amount: number }[];
  trading: boolean;
}) {
  const label = `${filters.grouping === "week" ? "Week of " : ""}${formatBucket(bucket.key, filters.grouping)}${filters.grouping === "month" ? "" : ` ${bucket.key.slice(0, 4)}`}`;
  const sources = SOURCES.filter((s) => bucket.bySource[s] > 0).sort((a, b) => bucket.bySource[b] - bucket.bySource[a]);
  const people = Object.entries(bucket.byCharacter)
    .map(([id, amount]) => ({ id: Number(id), amount }))
    .filter((c) => c.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  const bar = (amount: number, color: string) => (
    <span className="relative inline-block h-1.5 w-24 overflow-hidden rounded bg-border">
      <span className="absolute inset-y-0 left-0" style={{ width: `${bucket.total > 0 ? (amount / bucket.total) * 100 : 0}%`, background: color }} />
    </span>
  );
  return (
    <section className="space-y-3 rounded border border-accent/40 bg-surface p-4" aria-label={`Breakdown of ${label}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-medium">
          {label}: {formatIsk(bucket.total)}
          {filters.expenses && bucket.expenses > 0 && <span className="text-muted"> · net {formatIsk(bucket.total - bucket.expenses)}</span>}
        </h2>
        <Link href={hrefWith(filters, { at: null })} scroll={false} className="text-sm text-muted hover:text-foreground">
          × close
        </Link>
      </div>
      <div className="grid gap-6 text-sm md:grid-cols-3">
        <div>
          <h3 className="mb-2 text-xs text-muted">By source</h3>
          <ul className="space-y-1.5">
            {sources.map((s) => (
              <li key={s} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{SOURCE_LABELS[s]}</span>
                {bar(bucket.bySource[s], SOURCE_COLORS[s])}
                <span className="w-16 text-right tabular-nums" title={formatIskExact(bucket.bySource[s])}>
                  {formatIsk(bucket.bySource[s])}
                </span>
              </li>
            ))}
            {filters.expenses &&
              EXPENSES.filter((e) => bucket.byExpense[e] > 0).map((e) => (
                <li key={e} className="flex items-center gap-2 text-muted">
                  <span className="min-w-0 flex-1 truncate">{EXPENSE_LABELS[e]}</span>
                  <span className="w-16 text-right tabular-nums">{formatIsk(-bucket.byExpense[e])}</span>
                </li>
              ))}
          </ul>
          {trading && bucket.bySource.market > 0 && (
            <Link href={hrefWith(filters, {}, "trading")} className="mt-3 inline-block text-accent hover:underline">
              Which items sold, and their profit ↓
            </Link>
          )}
        </div>
        <div>
          <h3 className="mb-2 text-xs text-muted">By character</h3>
          <ul className="space-y-1.5">
            {people.map((c) => (
              <li key={c.id} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{names[c.id] ?? c.id}</span>
                {bar(c.amount, colorOf(c.id))}
                <span className="w-16 text-right tabular-nums">{formatIsk(c.amount)}</span>
              </li>
            ))}
          </ul>
        </div>
        {systems.length > 0 && (
          <div>
            <h3 className="mb-2 text-xs text-muted">Bounties by system</h3>
            <ul className="space-y-1.5">
              {systems.map((s) => (
                <li key={s.solarSystemId} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{s.name}</span>
                  <span className="w-16 text-right tabular-nums">{formatIsk(s.amount)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
