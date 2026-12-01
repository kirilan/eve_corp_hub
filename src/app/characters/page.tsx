import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { Suspense } from "react";
import { Notice } from "@/components/notice";
import { SignInButton } from "@/components/sign-in-button";
import { listCharacters } from "@/lib/auth/accounts";
import { getViewer } from "@/lib/auth/viewer";
import { type Feature, FEATURES, featuresWith, hasFeature } from "@/lib/eve/sso";
import { corporationLogoUrl, entityNames, portraitUrl } from "@/lib/eve/names";
import { makeMain, revokeAccess, shareOrders, unlink } from "./actions";

export const metadata: Metadata = { title: "Characters" };

/** SSO that links a character (or renews its token) asking for these features' scopes in one consent. */
function loginUrl(features: readonly Feature[]): string {
  const params = new URLSearchParams([["intent", "link"], ...features.map((f) => ["feature", f]), ["returnTo", "/characters"]]);
  return `/auth/login?${params}`;
}

const LINK_URL = loginUrl([]);
// Every feature at once: one EVE consent screen instead of one per feature.
const ALL_ACCESS_URL = loginUrl(FEATURES);

/** SSO for one more feature, repeating what the character already granted so the new token keeps it. */
function grantUrl(scopes: string[], feature: Feature): string {
  return loginUrl(featuresWith(scopes, feature));
}

const FEATURE_LABELS: Record<Feature, { on: string; off: string; grant: string }> = {
  fittings: { on: "Fitting sync allowed", off: "No fitting access", grant: "Allow fitting sync" },
  wallet: { on: "Income tracker allowed", off: "No wallet access", grant: "Allow income tracker" },
  markets: { on: "Market reading allowed", off: "No market access", grant: "Allow market reading" },
  skills: { on: "Skills & standings allowed", off: "No skills access", grant: "Allow skills & standings" },
  orders: { on: "Order tracking allowed", off: "No order access", grant: "Allow order tracking" },
  industry: { on: "Industry tracking allowed", off: "No industry access", grant: "Allow industry tracking" },
  assets: { on: "Asset reading allowed", off: "No asset access", grant: "Allow asset reading" },
  corpWallet: { on: "Corp wallet allowed", off: "No corp wallet access", grant: "Allow corp wallet" },
};

export default function CharactersPage({ searchParams }: PageProps<"/characters">) {
  return (
    <div className="space-y-6">
      <Suspense>
        <Notice searchParams={searchParams} />
      </Suspense>
      <div>
        <h1 className="text-2xl font-semibold">Characters</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted">
          Every character you log in with joins this profile, whichever EVE account it is on. Your main decides which
          corporation&apos;s shared fits you see. EVE logs in one character at a time, so add each alt separately; for
          a character on another EVE account, switch accounts in the EVE login window.
        </p>
        <p className="mt-2 max-w-2xl text-sm text-muted">
          Extra access is optional and per character. <em>Fitting sync</em> reads and writes saved fittings.{" "}
          <em>Income tracker</em> reads the wallet journal and keeps only income (bounties, ESS, missions, market and
          contract sales, rewards) and the taxes and fees charged on it, plus the character&apos;s market
          transactions (what it bought and sold, at what price) for trade profit, visible to you alone; nothing else
          in the wallet is stored. <em>Order tracking</em> reads the character&apos;s open market orders to show
          whether each is still the best price; orders are read when you open Personal income and not stored, unless
          you also choose <em>Share orders with corp</em>: then the character&apos;s open orders (item, station, side,
          price and units left) are kept, so corp members who share theirs too are told when one of you is priced
          ahead of the other. They are told only that it is a corp member, never which one. Turning sharing off
          deletes what was kept.{" "}
          <em>Industry tracking</em> reads the character&apos;s industry jobs and blueprints, so an item it built is costed
          from the materials that went into it; it works with the income tracker.{" "}
          <em>Asset reading</em> counts what the character still owns (hangars, containers, cargo and open sell
          orders, not fitted modules), so stock it bought and has not sold stops counting once it was used, fitted,
          reprocessed, contracted or lost; only the number of units of items you bought or built is kept, not where
          they are. It includes reading open orders. <em>Corp wallet</em> brings the wallets of the character&apos;s
          corporation into Personal income when its roles let it read them in game (Accountant, Junior Accountant or
          Director): income, charges and market trades of every division, shown only to you and to other members
          whose own characters can read them too.
          Revoking access keeps the history already collected until you delete it on the{" "}
          <Link href="/income" className="text-accent hover:underline">Personal income</Link> page; unlinking a
          character deletes it.
        </p>
        <p className="mt-2 max-w-2xl text-sm text-muted">
          <em>Market reading</em> reads the market of player structures the character can dock at, so{" "}
          <Link href="/industry" className="text-accent hover:underline">Industry</Link> can price items at 4-HWWF.
          Market prices are the same for everyone, so they are shared with every Drydock user; nothing about the
          character itself is read. <em>Skills &amp; standings</em> reads the character&apos;s skill levels and NPC
          standings when you pick it on Industry, to estimate its reprocessing yield, taxes and fees; they are used
          on that page only and never stored.
        </p>
      </div>
      <Suspense fallback={<p className="text-muted">Loading characters…</p>}>
        <CharacterList />
      </Suspense>
    </div>
  );
}

async function CharacterList() {
  const viewer = await getViewer();
  if (!viewer) {
    return <SignInButton returnTo="/characters" />;
  }
  const characters = await listCharacters(viewer.userId);
  const names = await entityNames(characters.flatMap((c) => [c.corporationId ?? 0, c.allianceId ?? 0]));

  return (
    <>
      <ul className="divide-y divide-border rounded border border-border bg-surface">
        {characters.map((character) => {
          const isMain = viewer.main?.id === character.id;
          const granted = (Object.keys(FEATURE_LABELS) as Feature[]).filter((f) => hasFeature(character.scopes, f));
          return (
            <li key={character.id} className="flex flex-wrap items-center gap-4 p-4">
              <Image src={portraitUrl(character.id, 128)} alt="" width={48} height={48} unoptimized className="rounded" />
              <div className="min-w-48 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{character.name}</span>
                  {isMain && (
                    <span className="rounded bg-accent/15 px-1.5 py-0.5 text-xs font-medium text-accent">Main</span>
                  )}
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-sm text-muted">
                  {character.corporationId && (
                    <>
                      <Image
                        src={corporationLogoUrl(character.corporationId)}
                        alt=""
                        width={16}
                        height={16}
                        unoptimized
                      />
                      <span>{names[character.corporationId] ?? `Corporation ${character.corporationId}`}</span>
                    </>
                  )}
                  {character.allianceId && <span>· {names[character.allianceId] ?? `Alliance ${character.allianceId}`}</span>}
                </div>
                <div className="mt-1 flex flex-wrap gap-x-3 text-xs">
                  {character.tokenError && granted.length === 0 ? (
                    <span className="text-amber-400">Access was revoked in EVE; grant it again to sync</span>
                  ) : (
                    (Object.keys(FEATURE_LABELS) as Feature[]).map((f) =>
                      granted.includes(f) ? (
                        <span key={f} className="text-emerald-400">
                          {FEATURE_LABELS[f].on}
                        </span>
                      ) : (
                        <span key={f} className="text-muted">
                          {FEATURE_LABELS[f].off}
                        </span>
                      ),
                    )
                  )}
                  {character.shareOrdersWithCorp && granted.includes("orders") && <span className="text-emerald-400">Orders shared with corp</span>}
                </div>
              </div>
              <div className="flex flex-wrap gap-2 text-sm">
                {granted.length < FEATURES.length - 1 && (
                  <a
                    href={ALL_ACCESS_URL}
                    className="rounded border border-accent px-3 py-1.5 font-medium text-accent hover:bg-accent/10"
                    title={`One EVE login that allows everything: ${FEATURES.map((f) => FEATURE_LABELS[f].grant.replace(/^Allow /, "")).join(", ")}. Log in as ${character.name}.`}
                  >
                    Allow all
                  </a>
                )}
                {(Object.keys(FEATURE_LABELS) as Feature[])
                  .filter((f) => !granted.includes(f))
                  .map((f) => (
                    <a
                      key={f}
                      href={grantUrl(character.scopes, f)}
                      className="rounded border border-border px-3 py-1.5 hover:border-accent"
                    >
                      {FEATURE_LABELS[f].grant}
                    </a>
                  ))}
                {granted.includes("orders") && (
                  <form action={shareOrders.bind(null, character.id, !character.shareOrdersWithCorp)}>
                    <button
                      className="rounded border border-border px-3 py-1.5 hover:border-accent"
                      title={
                        character.shareOrdersWithCorp
                          ? "Stop sharing this character's open orders and delete what was kept"
                          : "Keep this character's open orders so corp members who share theirs see when you compete, without seeing who"
                      }
                    >
                      {character.shareOrdersWithCorp ? "Stop sharing orders" : "Share orders with corp"}
                    </button>
                  </form>
                )}
                {granted.length > 0 && (
                  <form action={revokeAccess.bind(null, character.id)}>
                    <button
                      className="rounded border border-border px-3 py-1.5 hover:border-foreground"
                      title="Forgets this character's token, turning off every feature it allowed. Grant again any time."
                    >
                      Revoke access
                    </button>
                  </form>
                )}
                {!isMain && (
                  <>
                    <form action={makeMain.bind(null, character.id)}>
                      <button className="rounded border border-border px-3 py-1.5 hover:border-accent">Make main</button>
                    </form>
                    <form action={unlink.bind(null, character.id)}>
                      <button className="rounded border border-border px-3 py-1.5 text-red-300 hover:border-red-400">
                        Unlink
                      </button>
                    </form>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-3">
        <a href={ALL_ACCESS_URL} className="inline-block rounded bg-accent px-4 py-2 font-medium text-black hover:brightness-110">
          Add a character with all access
        </a>
        <a href={LINK_URL} className="inline-block rounded border border-border px-4 py-2 hover:border-accent">
          Add a character, no access
        </a>
      </div>
      <p className="max-w-2xl text-xs text-muted">
        <em>Allow all</em> and <em>Add a character with all access</em> ask EVE for every feature above in one login. In
        the EVE login window, pick the character you mean: the access goes to whichever character you log in as.
      </p>
    </>
  );
}
