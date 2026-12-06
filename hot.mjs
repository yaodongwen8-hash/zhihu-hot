const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const DEEPSEEK_KEY = process.env.DEEPSEEK_KEY;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const todayCN = () =>
  new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

const strip = (s) =>
  (s || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

async function getJson(url, headers = {}) {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json", ...headers }
  });
  if (!r.ok) throw new Error(url + " → HTTP " + r.status);
  return r.json();
}

/* ---------- B 站热搜 ---------- */
async function getBili() {
  const d = await getJson(
    "https://api.bilibili.com/x/web-interface/search/square?limit=50",
    { Referer: "https://www.bilibili.com" }
  );
  const list = d?.data?.trending?.list || [];
  return list.map((it, i) => ({
    source: "bilibili",
    topic: (it.show_name || it.keyword || "").trim(),
    rank: i + 1,
    heat: it.heat_score ? Math.round(it.heat_score / 10000) + "万" : "",
    url:
      "https://search.bilibili.com/all?keyword=" +
      encodeURIComponent(it.keyword || it.show_name || "")
  })).filter((x) => x.topic);
}

/* ---------- 知乎日报 ---------- */
async function getZhihuDaily() {
  const d = await getJson("https://news-at.zhihu.com/api/4/news/latest");
  const list = (d?.stories || []).slice(0, 2);
  const out = [];
  for (const s of list) {
    let body = "";
    try {
      const detail = await getJson(
        "https://news-at.zhihu.com/api/4/news/" + s.id
      );
      body = strip(detail.body || "").slice(0, 900);
    } catch (e) {
      body = "";
    }
    out.push({
      source: "zhihu_daily",
      topic: s.title,
      rank: null,
      heat: s.hint || "",
      url: "https://daily.zhihu.com/story/" + s.id,
      body
    });
  }
  return out;
}

/* ---------- AI ---------- */
async function ai(prompt, jsonMode = true) {
  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + DEEPSEEK_KEY
    },
    body: JSON.stringify({
      model: "deepseek-chat",
      messages: [{ role: "user", content: prompt }],
      ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
      temperature: 0.7
    })
  });
  if (!res.ok) throw new Error("DeepSeek " + res.status);
  const d = await res.json();
  return d.choices?.[0]?.message?.content || "{}";
}

async function pickTopics(list) {
  const numbered = list
    .map((x, i) => `${i + 1}. ${x.topic}`)
    .join("\n");

  const prompt = `下面是今天 B 站热搜的标题（编号从 1 开始）：

${numbered}

请从中挑出 5 个属于「社会时事 / 民生 / 科技 / 经济 / 教育 / 国际」的话题。
必须排除：明星八卦、综艺、游戏赛事、动漫、网红日常、纯娱乐。

严格输出 JSON：{"picks":[编号,编号,编号,编号,编号]}`;

  const raw = await ai(prompt);
  const j = JSON.parse(raw);
  const picks = Array.isArray(j.picks) ? j.picks : [];
  return picks
    .map((n) => list[n - 1])
    .filter(Boolean)
    .slice(0, 5);
}

async function explain(item) {
  const kind = item.source === "bilibili" ? "B站热搜话题" : "知乎日报文章";
  const prompt = `你是一位善于启发的编辑，读者是想提升认知、了解社会的普通人。

类型：${kind}
标题：${item.topic}
${item.body ? "正文材料：" + item.body : "（无正文，请基于你对这个话题的了解来写）"}

请严格输出 JSON：
{
  "summary": "这件事是什么、背景如何，用大白话说清楚。120字以内",
  "insight": "为什么值得关注：它折射了什么社会现象，和你我的生活或工作有什么关系。120字以内",
  "think_about": "给读者留一个开放式的追问，不给结论。60字以内"
}`;

  const raw = await ai(prompt);
  const j = JSON.parse(raw);
  return {
    summary: j.summary || "",
    insight: j.insight || "",
    think_about: j.think_about || ""
  };
}

/* ---------- 数据库 ---------- */
async function sbGet(path) {
  const r = await fetch(SUPABASE_URL + path, {
    headers: { apikey: SUPABASE_KEY, Authorization: "Bearer " + SUPABASE_KEY }
  });
  if (!r.ok) throw new Error("Supabase GET " + r.status);
  return r.json();
}

async function sbInsert(rows) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/hot_topics", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: SUPABASE_KEY,
      Authorization: "Bearer " + SUPABASE_KEY,
      Prefer: "return=minimal"
    },
    body: JSON.stringify(rows)
  });
  if (!r.ok)
    throw new Error("Supabase POST " + r.status + " " + (await r.text()).slice(0, 200));
}

/* ---------- 主流程 ---------- */
async function main() {
  const batch = todayCN();
  const picked = [];

  try {
    const bili = await getBili();
    console.log("bilibili raw:", bili.length);
    const chosen = await pickTopics(bili.slice(0, 30));
    console.log("bilibili picked:", chosen.length);
    picked.push(...chosen);
  } catch (e) {
    console.log("bilibili failed:", e.message);
  }

  try {
    const zd = await getZhihuDaily();
    console.log("zhihu daily:", zd.length);
    picked.push(...zd);
  } catch (e) {
    console.log("zhihu daily failed:", e.message);
  }

  if (!picked.length) {
    console.log("没有任何话题可写入");
    process.exit(1);
  }

  const rows = [];
  for (const it of picked) {
    const dup = await sbGet(
      `/rest/v1/hot_topics?select=id&batch_date=eq.${batch}&source=eq.${it.source}&topic=eq.${encodeURIComponent(it.topic)}`
    );
    if (dup && dup.length) continue;

    try {
      const ex = await explain(it);
      rows.push({
        source: it.source,
        topic: it.topic,
        url: it.url,
        rank: it.rank,
        heat: it.heat,
        summary: ex.summary,
        insight: ex.insight,
        think_about: ex.think_about,
        batch_date: batch
      });
    } catch (e) {
      console.log("ai fail:", it.topic.slice(0, 20), e.message);
    }
  }

  if (!rows.length) {
    console.log("没有新内容");
    return;
  }

  await sbInsert(rows);
  console.log("inserted:", rows.length);
}

main().catch((e) => {
  console.log("fatal:", e.message);
  process.exit(1);
});
