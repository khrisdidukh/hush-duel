/* eslint-disable */
// Browser end-to-end test on Sepolia: plays a full solo duel (5 sealed rounds + a peek) in the public web app
// against the real Zama Protocol (relayer, coprocessors, threshold KMS), reveals, and checks the verified result.
// With REC_DIR set it also records a 1080p video with on-screen captions and writes REC_DIR/timeline.json
// (caption changes and "waiting for Sepolia" spans), which scripts/edit-demo.py uses to fast-forward the waits.
//
//   SESSION_KEY_FILE=keys/session.json node e2e/sepolia-duel.cjs
//
// SESSION_KEY_FILE holds {"privateKey":"0x..."} of a funded Sepolia test key (gitignored keys/ folder). The key is
// put into the page's local storage as the app's session key and never printed.
const fs = require("fs");
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");
const URL = process.env.APP_URL || "https://khrisdidukh.github.io/hush-duel/";
const REC = process.env.REC_DIR;
const KEY_FILE = process.env.SESSION_KEY_FILE || "keys/session.json";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const pk = JSON.parse(fs.readFileSync(KEY_FILE, "utf8")).privateKey;
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const ctx = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    ...(REC ? { recordVideo: { dir: REC, size: { width: 1920, height: 1080 } } } : {}),
  });
  await ctx.addInitScript((k) => {
    try {
      localStorage.setItem("hush.sessionKey.v1", k);
    } catch {}
  }, pk);
  const page = await ctx.newPage();
  const t0 = Date.now();
  const now = () => (Date.now() - t0) / 1000;
  const timeline = { captions: [], waits: [] };
  const errors = [];
  global.__page = page;
  global.__errors = errors;
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  const mark = (s) => console.log(now().toFixed(1) + "s", s);

  const overlay = async (id, css, text) =>
    page.evaluate(
      ([id, css, t]) => {
        let el = document.getElementById(id);
        if (!el) {
          el = document.createElement("div");
          el.id = id;
          el.style.cssText = css;
          document.body.appendChild(el);
        }
        el.textContent = t;
        el.style.display = t ? "block" : "none";
      },
      [id, css, text],
    );
  const cap = async (text) => {
    timeline.captions.push({ t: now(), text });
    await overlay(
      "__cap",
      "position:fixed;left:50%;bottom:28px;transform:translateX(-50%);max-width:1500px;padding:14px 26px;background:rgba(10,10,14,.88);color:#fff;font:600 30px/1.3 system-ui,sans-serif;border-radius:12px;z-index:99999;text-align:center;pointer-events:none",
      text,
    );
  };
  // Waiting on Sepolia (block time, relayer, KMS). Marked on screen and fast-forwarded in the edit.
  const wait = async (label, fn) => {
    const start = now();
    await overlay(
      "__ff",
      "position:fixed;right:24px;top:84px;padding:8px 14px;background:#1d1d24;color:#ffd27a;font:600 20px/1.2 system-ui,sans-serif;border-radius:8px;z-index:99999;pointer-events:none",
      `⏩ ${label} (fast-forwarded)`,
    );
    try {
      return await fn();
    } finally {
      await overlay("__ff", "", "");
      timeline.waits.push({ start, end: now(), label });
    }
  };

  await page.goto(URL);
  await page.waitForLoadState("networkidle");
  await cap("Hush: a card duel where nobody sees the cards. Live on Sepolia, built on the Zama Protocol (FHEVM).");
  await sleep(5000);
  await cap("khrisdidukh.github.io/hush-duel: a static site, no backend. Just the contract and Zama's relayer.");
  await sleep(4500);
  await cap("This browser holds a small Sepolia session key, so moves need no wallet pop-ups.");
  await page.waitForFunction(
    () => {
      const b = document.querySelector(".bal");
      return b && parseFloat(b.textContent) > 0.0005;
    },
    null,
    { timeout: 60000 },
  );
  await sleep(3500);
  await cap("Start a duel against a bot whose hand and whole play plan are encrypted.");
  await sleep(2000);
  await page.getByRole("button", { name: "Duel the bot" }).click();
  await wait("Dealing both hands on Sepolia", () => page.waitForSelector(".table", { timeout: 300000 }));
  mark("table");
  await cap("Both hands come from encrypted on-chain randomness. Only my key can decrypt mine.");
  await wait("Decrypting my hand through the Zama KMS", () =>
    page.waitForFunction(() => document.querySelectorAll(".my-row .cards button:not([disabled])").length === 5, null, {
      timeout: 300000,
    }),
  );
  mark("hand decrypted");
  await sleep(4500);
  const order = [0, 1, 2, 3, 4];
  for (let r = 0; r < 5; r++) {
    if (r === 2) {
      await cap("Peek once: secretly look at one bot card. Even which card I chose stays encrypted.");
      await sleep(1500);
      await page.getByRole("button", { name: "Peek once" }).click();
      await sleep(1500);
      await page.locator(".opp-row .cards button").nth(4).click();
      await wait("Peek: encrypted index, private ACL grant", () =>
        page.waitForFunction(() => document.body.innerText.includes("you peeked"), null, { timeout: 300000 }),
      );
      mark("peeked");
      await cap("Only I can see it: the bot's top card is revealed to me, nobody else.");
      await sleep(4500);
    }
    const t = order[r];
    await cap(
      r === 0
        ? "Round 1 is worth 1 point, round 5 is worth 5. I pick a card and play it face down."
        : r === 1
          ? "I only learn win, loss or tie. The app updates the odds for every hidden bot card."
          : r === 2
            ? "Round 3. My card leaves the browser only as a ciphertext with a ZK input proof."
            : r === 3
              ? "The contract compares two cards it cannot read and keeps a score it cannot read."
              : "Last round, worth 5 plus any carried pot.",
    );
    await sleep(1500);
    await page.locator(".my-row .cards button").nth(t).click();
    await sleep(1500);
    await page.getByRole("button", { name: "Play face down" }).click();
    await wait(`Round ${r + 1}: sealed move on Sepolia, private result`, async () => {
      if (r < 4)
        await page.waitForFunction((n) => document.body.innerText.includes(`Round ${n + 1} of 5`), r + 1, {
          timeout: 300000,
        });
      else await page.getByRole("button", { name: "Reveal and verify the result" }).waitFor({ timeout: 300000 });
      await page.waitForFunction(() => !document.querySelector(".steps li.active"), null, { timeout: 300000 });
      await page.waitForFunction(
        (n) => document.querySelectorAll(".track-slot.is-win, .track-slot.is-loss, .track-slot.is-tie").length >= n,
        r + 1,
        { timeout: 300000 },
      );
    });
    mark("played round " + (r + 1));
    await sleep(3500);
  }
  await cap("After round 5 the encrypted scores are marked publicly decryptable.");
  await sleep(4000);
  await page.getByRole("button", { name: "Reveal and verify the result" }).click();
  await cap("The contract checks the KMS decryption proof on-chain, then every card is revealed and replayed.");
  await wait("Public decryption + on-chain proof check", () => page.waitForSelector(".verdict", { timeout: 300000 }));
  await wait("Revealing every card", () =>
    page.waitForFunction(() => document.body.innerText.includes("Replaying the revealed cards"), null, {
      timeout: 300000,
    }),
  );
  mark("finished");
  await sleep(4000);
  await cap("Every transaction is on Sepolia and linked in the activity panel on the right.");
  await page.mouse.wheel(0, 700);
  await sleep(5500);
  await cap("Hush: confidentiality turns a card game into pure deduction. Testnet only, nothing to bet.");
  await sleep(5000);
  await cap("");

  const body = await page.locator("body").innerText();
  const duel = (await page.url()).match(/duel\/(\d+)/)?.[1];
  const txs = await page.$$eval(".activity a", (as) => as.map((a) => a.href));
  const checks = {
    "on Sepolia": body.includes("Sepolia testnet"),
    "score verified on-chain": body.includes("Final scores verified on-chain"),
    "replay matches verified score": body.includes("Replaying the revealed cards gives exactly the score"),
    "peek granted privately": body.includes("Peeked at one hidden card"),
    "no page errors": errors.length === 0,
  };
  console.log("DUEL", duel);
  console.log("TXS", JSON.stringify(txs));
  console.log("ERRORS", JSON.stringify(errors.slice(0, 10)));
  for (const [k, v] of Object.entries(checks)) console.log(v ? "PASS" : "FAIL", k);
  if (Object.values(checks).some((v) => !v)) process.exitCode = 1;
  await page.screenshot({ path: process.env.SHOT || "e2e-sepolia-final.png" });
  if (REC) fs.writeFileSync(`${REC}/timeline.json`, JSON.stringify({ duel, txs, ...timeline }, null, 2));
  await ctx.close();
  await browser.close();
})().catch(async (e) => {
  console.error("FAIL", e.message);
  try {
    const p = global.__page;
    console.log("BODY", (await p.locator("body").innerText()).slice(0, 4000));
    console.log("ERR", JSON.stringify(global.__errors));
    await p.screenshot({ path: "e2e-sepolia-fail.png" });
  } catch (x) {
    console.log(x);
  }
  process.exit(1);
});
