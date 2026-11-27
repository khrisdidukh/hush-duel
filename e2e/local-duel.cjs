/* eslint-disable */
// Browser end-to-end test: plays a full solo duel in the web app against a local FHEVM mock node and checks the
// verified result. Also used (REC_DIR=...) to record the demo video with on-screen captions.
// Run: see README, "Local rehearsal (no testnet ETH needed)".
// Plays a full solo duel in the Hush web app (local FHEVM mock node) and optionally records it.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");
const URL = process.env.APP_URL || "http://localhost:5179/hush-duel/";
const REC = process.env.REC_DIR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const ctx = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    ...(REC ? { recordVideo: { dir: REC, size: { width: 1920, height: 1080 } } } : {}),
  });
  const page = await ctx.newPage();
  const errors = [];
  global.__page = page;
  global.__errors = errors;
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  const cap = async (text) => {
    await page.evaluate((t) => {
      let el = document.getElementById("__cap");
      if (!el) {
        el = document.createElement("div");
        el.id = "__cap";
        el.style.cssText =
          "position:fixed;left:50%;bottom:28px;transform:translateX(-50%);max-width:1500px;padding:14px 26px;background:rgba(10,10,14,.86);color:#fff;font:600 30px/1.3 system-ui,sans-serif;border-radius:12px;z-index:99999;text-align:center;pointer-events:none";
        document.body.appendChild(el);
      }
      el.textContent = t;
      el.style.display = t ? "block" : "none";
    }, text);
  };
  const t0 = Date.now();
  const mark = (s) => console.log(((Date.now() - t0) / 1000).toFixed(1) + "s", s);
  await page.goto(URL);
  await page.waitForLoadState("networkidle");
  await cap("Hush: a card duel where nobody sees the cards. Built on the Zama Protocol (FHEVM).");
  await sleep(4500);
  await cap("Local rehearsal: the same contract on a hardhat node with Zama's FHEVM mock.");
  await page.getByRole("button", { name: "Use a session key" }).click();
  await page.waitForFunction(
    () => {
      const b = document.querySelector(".bal");
      return b && parseFloat(b.textContent) > 1;
    },
    null,
    { timeout: 60000 },
  );
  mark("funded");
  await sleep(2500);
  await cap("Start a duel against a bot whose hand and whole play plan are encrypted.");
  await page.getByRole("button", { name: "Duel the bot" }).click();
  await page.waitForSelector(".table", { timeout: 120000 });
  mark("table");
  await cap("Both hands are dealt with encrypted on-chain randomness. Only you can decrypt yours.");
  await page.waitForFunction(
    () => document.querySelectorAll(".my-row .cards button:not([disabled])").length === 5,
    null,
    { timeout: 120000 },
  );
  mark("hand decrypted");
  await sleep(3500);
  const order = [0, 1, 2, 3, 4];
  for (let r = 0; r < 5; r++) {
    if (r === 2) {
      await cap("Peek once: secretly look at one bot card. Which card you chose stays encrypted.");
      await page.getByRole("button", { name: "Peek once" }).click();
      await sleep(1200);
      await page
        .locator(".opp-row .cards button")
        .nth(4)
        .click()
        .catch(async () => {
          await page.locator(".opp-row .cards > *").nth(4).click();
        });
      await page.waitForFunction(() => document.body.innerText.includes("you peeked"), null, { timeout: 120000 });
      mark("peeked");
      await sleep(3000);
    }
    const t = order[r];
    await cap(
      r === 0
        ? "Round 1 is worth 1 point, round 5 is worth 5. Pick a card and play it face down."
        : r === 1
          ? "You only learn win, loss or tie. The app updates the odds for every hidden bot card."
          : r === 3
            ? "The contract compares two cards it cannot read and keeps a score it cannot read."
            : r === 4
              ? "Last round, worth 5. Every move is an encrypted tier index with a ZK input proof."
              : `Round ${r + 1}.`,
    );
    const btn = page.locator(".my-row .cards button").nth(t);
    await btn.click();
    await sleep(900);
    await page.getByRole("button", { name: "Play face down" }).click();
    mark("played round " + (r + 1));
    if (r < 4) {
      await page.waitForFunction(
        (n) => {
          const cur = document.querySelector(".track");
          return document.body.innerText.includes(`Round ${n + 1} of 5`);
        },
        r + 1,
        { timeout: 60000 },
      );
    }
    await sleep(3000);
  }
  await cap("After round 5 the scores are marked publicly decryptable.");
  await page.getByRole("button", { name: "Reveal and verify the result" }).waitFor({ timeout: 180000 });
  await sleep(2500);
  await page.getByRole("button", { name: "Reveal and verify the result" }).click();
  await cap("The contract checks the KMS decryption proof on-chain, then every card is revealed and replayed.");
  await page.waitForSelector(".verdict, .end-verdict, [class*=verdict]", { timeout: 180000 });
  mark("finished");
  await sleep(2500);
  await page.mouse.wheel(0, 600);
  await sleep(5000);
  await cap("Hush: confidentiality turns a card game into pure deduction. Testnet only, nothing to bet.");
  await sleep(4500);
  console.log("ERRORS", JSON.stringify(errors.slice(0, 10)));
  const body = await page.locator("body").innerText();
  const checks = {
    "score verified on-chain": body.includes("Final scores verified on-chain"),
    "replay matches verified score": body.includes("Replaying the revealed cards gives exactly the score"),
    "peek granted privately": body.includes("Peeked at one hidden card"),
    "no page errors": errors.length === 0,
  };
  for (const [k, v] of Object.entries(checks)) console.log(v ? "PASS" : "FAIL", k);
  if (Object.values(checks).some((v) => !v)) process.exitCode = 1;
  await page.screenshot({ path: process.env.SHOT || "e2e-final.png" });
  await ctx.close();
  await browser.close();
})().catch(async (e) => {
  console.error("FAIL", e.message);
  try {
    const p = global.__page;
    console.log("BODY", (await p.locator("body").innerText()).slice(0, 4000));
    console.log("ERR", JSON.stringify(global.__errors));
    await p.screenshot({ path: "e2e-fail.png" });
  } catch (x) {
    console.log(x);
  }
  process.exit(1);
});
