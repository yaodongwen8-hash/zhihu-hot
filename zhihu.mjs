import { chromium } from "playwright";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const DEEPSEEK_KEY = process.env.DEEPSEEK_KEY;
const MAX_ITEMS = 8;

const todayCN = () =>
  new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

async function sbGet(path) {
  const r = await fetch(SUPABASE_URL + path, {
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: "Bearer " + SUPABASE_KEY
    }
  });
  if (!r.ok) throw new Error("Supabase GET " + r.status);
  return r.json();
}

async function sbInsert(rows) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/zhihu_hot", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: SUPABASE_KEY,
      Authorization: "Bearer " + SUPABASE_KEY,
      Prefer: "return=minimal"
    },
    body: JSON.stringify(rows)
  });
  if (!r.ok) {
    throw new Error("Supabase POST " + r.status + " " + (await r.text()).slice(0, 200));
  }
}

async function scrape() {
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const ctx = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    viewport: { width: 1366, height: 900 },
    locale: "zh-CN"
  });
  const page = await ctx.newPage();

  await page.goto("https://www.zhihu.com/hot", {
    waitUntil: "domcontentloaded",
    timeout: 60000
  });
  await page.waitForTimeout(5000);

  let items = [];

  try {
    const api = await page.evaluate(async () => {
      const r = await fetch(
        "https://www.zhihu.com/api/v3/feed/topstory/hot-lists/total?limit=50",
        { headers: { "x-requested-with": "fetch" } }
      );
      if (!r.ok) return null;
      return await r.json();
    });

    if (api && api.data && api.data.length) {
      items = api.data.map((it, i) => {
        const t = it.target || {};
        return {
          question: (t.title || "").trim(),
          url: t.id ? `https://www.zhihu.com/question/${t.id}` : t.url || "",
          rank: i + 1,
          hot: it.detail_text || ""
        };
      });
    }
  } catch (e) {
    console.log("api failed:", e.message);
  }

  if (!items.length) {
    items = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll(".HotList-item, .HotItem").forEach((el, i) => {
        const titleEl = el.querySelector(".HotItem-title, .HotList-itemTitle");
        const linkEl = el.querySelector('a[href*="/question/"]');
        const hotEl = el.querySelector(".HotItem-metrics, .HotList-itemMetrics");
        if (!titleEl) return;
        out.push({
          question: titleEl.textContent.trim(),
          url: linkEl ? linkEl.href : "",
          rank: i + 1,
          hot: hotEl ? hotEl.textContent.trim() : ""
        });
      });
      return out;
    });
  }

  await browser.close();
  return items.filter((x) => x.question && x.url);
}

async function explain(item) {
  const prompt = `你是一位善于启发的编辑，读者是想提升认知、了解社会的普通人。

知乎热榜问题：${item.question}

请严格输出 JSON：
{
  "excerpt": "用两三句话说明这个问题在问什么、背景是什么。100字以内",
  "core_debate": "这个问题真正的分歧点在哪：不同立场的人在争什么。120字以内",
  "social_context": "为什么这个问题会被这么多人关注，它折射了什么社会现象。120字以内",
  "think_about": "给读者留一个开放式的追问，不给结论，引导他自己思考。60字以内"
}`;

  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + DEEPSEEK_KEY
    },
    body: JSON.stringify({
      model: "deepseek-chat",
      messages: [{ role: "user", content: prompt }],
      response_format: { type: "json_object" },
      temperature: 0.7
    })
  });

  if (!res.ok) throw new Error("DeepSeek " + res.status);
  const d = await res.json();
  const j = JSON.parse(d.choices?.[0]?.message?.content || "{}");
  return {
    excerpt: j.excerpt || "",
    core_debate: j.core_debate || "",
    social_context: j.social_context || "",
    think_about: j.think_about || ""
  };
}

async function main() {
  const all = await scrape();
  console.log("scraped:", all.length);
  if (!all.length) {
    console.log("没抓到内容，可能是反爬或页面结构变了");
    process.exit(1);
  }

  const batch = todayCN();
  const rows = [];

  for (const it of all.slice(0, MAX_ITEMS)) {
    const dup = await sbGet(
      `/rest/v1/zhihu_hot?select=id&batch_date=eq.${batch}&url=eq.${encodeURIComponent(it.url)}`
    );
    if (dup && dup.length) continue;

    try {
      const ex = await explain(it);
      rows.push({
        question: it.question,
        url: it.url,
        rank: it.rank,
        hot: it.hot,
        excerpt: ex.excerpt,
        core_debate: ex.core_debate,
        social_context: ex.social_context,
        think_about: ex.think_about,
        batch_date: batch
      });
    } catch (e) {
      console.log("ai fail:", it.question.slice(0, 20), e.message);
    }
  }

  if (!rows.length) {
    console.log("没有新内容可写入");
    return;
  }

  await sbInsert(rows);
  console.log("inserted:", rows.length);
}

main().catch((e) => {
  console.log("fatal:", e.message);
  process.exit(1);
});
