
import {
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

// ============================================================
// Configuration
// ============================================================

const OWNER = process.env.GH_OWNER?.trim();
const TOKEN = process.env.GH_STATS_TOKEN?.trim();
const CONTRIBUTIONS_TOKEN =
  process.env.GH_CONTRIBUTIONS_TOKEN?.trim() || TOKEN;

const OUTPUT_DIR = "assets/github-stats";
const API_VERSION = "2026-03-10";
const CONCURRENCY = 8;

function parseList(value = "") {
  return [
    ...new Set(
      value
        .split(/[\n,]/)
        .map((item) => item.trim())
        .filter((item) => item && !item.startsWith("#"))
    ),
  ];
}

const ORGANIZATIONS = parseList(
  process.env.GH_ORGS
);

const EXCLUDED_REPOS = new Set(
  parseList(process.env.GH_EXCLUDED_REPOS)
    .map((name) => name.toLowerCase())
);

const EXCLUDE_ARCHIVED =
  process.env.GH_EXCLUDE_ARCHIVED === "true";

if (!OWNER || !TOKEN) {
  throw new Error("Missing GH_OWNER or GH_STATS_TOKEN");
}

// ============================================================
// Themes
// ============================================================

const THEMES = {
  dark: {
    bg: "transparent", // 改为透明背景
    border: "#1b3248",
    title: "#006aff",
    icon: "#1d7afc",
    label: "#5c768d",
    value: "#2b7a8c",
    text: "#5c768d",
    muted: "#486075",
    track: "rgba(136, 153, 166, 0.2)",      // 改为半透明，避免浅色底突兀
    ringTrack: "rgba(136, 153, 166, 0.2)",  // 改为半透明
    ringFill: "#006aff",
    other: "#484f58",
  },

  light: {
    bg: "transparent", // 改为透明背景
    border: "#d0d7de",
    title: "#0969da",
    icon: "#0969da",
    label: "#57606a",
    value: "#0550ae",
    text: "#24292f",
    muted: "#57606a",
    track: "rgba(175, 184, 193, 0.3)",
    ringTrack: "rgba(175, 184, 193, 0.3)",
    ringFill: "#0969da",
    other: "#afb8c1",
  },
};

const LANGUAGE_PALETTE = [
  "#3572A5",
  "#f1e05a",
  "#dea584",
  "#b07219",
  "#a97bff",
  "#563d7c",
  "#e34c26",
  "#89e051",
];

// ============================================================
// GraphQL Queries
// ============================================================

const PROFILE_QUERY = `
query($login: String!) {
  user(login: $login) {
    followers {
      totalCount
    }
  }
}
`;

const CONTRIBUTIONS_QUERY = `
query($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      totalCommitContributions
      totalPullRequestContributions
      totalIssueContributions
    }
  }
}
`;

const USER_REPOSITORIES_QUERY = `
query($login: String!, $after: String) {
  user(login: $login) {
    repositories(
      first: 100
      after: $after
      ownerAffiliations: [OWNER]
      isFork: false
    ) {
      nodes {
        name
        nameWithOwner
        isArchived
        stargazerCount
        languages(
          first: 100
          orderBy: {
            field: SIZE
            direction: DESC
          }
        ) {
          edges {
            node {
              name
              color
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
}
`;

const ORGANIZATION_REPOSITORIES_QUERY = `
query($login: String!, $after: String) {
  organization(login: $login) {
    repositories(
      first: 100
      after: $after
      ownerAffiliations: [OWNER]
      isFork: false
    ) {
      nodes {
        name
        nameWithOwner
        isArchived
        stargazerCount
        languages(
          first: 100
          orderBy: {
            field: SIZE
            direction: DESC
          }
        ) {
          edges {
            node {
              name
              color
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
}
`;

// ============================================================
// GitHub API
// ============================================================

async function graphql(query, variables, token = TOKEN) {
  const response = await fetch(
    "https://api.github.com/graphql",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        query,
        variables,
      }),
      signal: AbortSignal.timeout(30_000),
    }
  );

  const result = await response.json();

  if (!response.ok || result.errors?.length) {
    throw new Error(
      `GraphQL request failed: ${JSON.stringify(
        result.errors ?? result
      )}`
    );
  }

  return result.data;
}

async function rest(endpoint) {
  const response = await fetch(
    `https://api.github.com${endpoint}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${TOKEN}`,
        "X-GitHub-Api-Version": API_VERSION,
      },
      signal: AbortSignal.timeout(30_000),
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      `GitHub REST API failed (${response.status}): ` +
      JSON.stringify(result)
    );
  }

  return result;
}

// ============================================================
// Repository Collection
// ============================================================

async function fetchRepositoryConnection(kind, login) {
  const isOrganization = kind === "organization";

  const query = isOrganization
    ? ORGANIZATION_REPOSITORIES_QUERY
    : USER_REPOSITORIES_QUERY;

  const repositories = [];
  let after = null;

  do {
    const data = await graphql(query, {
      login,
      after,
    });

    const connection = data[kind]?.repositories;

    if (!connection) {
      throw new Error(
        `Unable to access ${kind}: ${login}`
      );
    }

    repositories.push(...connection.nodes);

    if (!connection.pageInfo.hasNextPage) {
      break;
    }

    after = connection.pageInfo.endCursor;

    if (!after) {
      throw new Error(
        `Missing pagination cursor: ${login}`
      );
    }
  } while (true);

  console.log(
    `[${kind}] ${login}: ${repositories.length} repositories`
  );

  return repositories;
}

async function fetchRepositories() {
  const sources = [
    {
      kind: "user",
      login: OWNER,
    },

    ...ORGANIZATIONS?.map((login) => ({
      kind: "organization",
      login,
    })),
  ];

  // Fetch personal and organization repositories concurrently.
  const groups = await Promise.all(
    sources.map(({ kind, login }) =>
      fetchRepositoryConnection(kind, login)
    )
  );

  // Deduplicate by owner/repository.
  const unique = new Map();

  for (const repo of groups.flat()) {
    const fullName = repo.nameWithOwner.toLowerCase();

    unique.set(fullName, repo);
  }

  return [...unique.values()];
}

// ============================================================
// Repository Filtering
// ============================================================

function filterRepositories(repositories) {
  const included = [];
  const excluded = [];

  for (const repo of repositories) {
    const name = repo.name.toLowerCase();
    const fullName = repo.nameWithOwner.toLowerCase();

    const manuallyExcluded =
      EXCLUDED_REPOS.has(name) ||
      EXCLUDED_REPOS.has(fullName);

    const archivedExcluded =
      EXCLUDE_ARCHIVED && repo.isArchived;

    if (manuallyExcluded || archivedExcluded) {
      excluded.push(repo.nameWithOwner);
      continue;
    }

    included.push(repo);
  }

  console.log("\nRepository filtering:");
  console.log(`Total:    ${repositories.length}`);
  console.log(`Included: ${included.length}`);
  console.log(`Excluded: ${excluded.length}`);

  if (excluded.length) {
    console.log(excluded.join("\n"));
  }

  return included;
}

// ============================================================
// Concurrency Utility
// ============================================================

async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;

  await Promise.all(
    Array.from(
      { length: Math.min(limit, items.length) },
      async () => {
        while (cursor < items.length) {
          const index = cursor++;
          results[index] = await mapper(items[index]);
        }
      }
    )
  );

  return results;
}

// ============================================================
// Language Statistics
// ============================================================

async function fetchLanguageTotals(repositories) {
  // REST API returns complete language byte counts.
  const responses = await mapLimit(
    repositories,
    CONCURRENCY,
    async (repo) => {
      const [repoOwner, repoName] =
        repo.nameWithOwner.split("/");

      if (!repoOwner || !repoName) {
        throw new Error(
          `Invalid repository name: ${repo.nameWithOwner}`
        );
      }

      return rest(
        `/repos/${encodeURIComponent(repoOwner)}/` +
        `${encodeURIComponent(repoName)}/languages`
      );
    }
  );

  const totals = new Map();
  const colors = new Map();

  // Collect official GitHub language colors.
  for (const repo of repositories) {
    for (const edge of repo.languages.edges) {
      const { name, color } = edge.node;

      if (color) {
        colors.set(name, color);
      }
    }
  }

  // Aggregate language bytes across all included repositories.
  for (const languages of responses) {
    for (const [name, bytes] of Object.entries(languages)) {
      totals.set(
        name,
        (totals.get(name) ?? 0) + bytes
      );
    }
  }

  return [...totals.entries()]
    .map(([name, bytes]) => ({
      name,
      bytes,
      color: colors.get(name),
    }))
    .sort(
      (a, b) =>
        b.bytes - a.bytes ||
        a.name.localeCompare(b.name)
    );
}

// ============================================================
// SVG Utilities & Icons
// ============================================================

const CARD_WIDTH = 480;
const CARD_HEIGHT = 220;

const ICONS = {
  star: `<path d="M8 .25a.75.75 0 0 1 .673.418l1.882 3.815 4.21.612a.75.75 0 0 1 .416 1.279l-3.046 2.97.719 4.192a.751.751 0 0 1-1.088.791L8 12.347l-3.766 1.98a.75.75 0 0 1-1.088-.79l.72-4.194L.818 6.374a.75.75 0 0 1 .416-1.28l4.21-.611L7.327.668A.75.75 0 0 1 8 .25Z"/>`,
  commit: `<path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm8-3.5a.75.75 0 0 1 .75.75v2.69l1.78 1.78a.75.75 0 1 1-1.06 1.06l-2-2A.75.75 0 0 1 7.25 8V5.25A.75.75 0 0 1 8 4.5Z"/>`,
  pr: `<path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.423a.25.25 0 0 1 0-.354Z"/>`,
  issue: `<path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"/><path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z"/>`,
  contributed: `<path d="M0 1.75A.75.75 0 0 1 .75 1h4.253c1.227 0 2.317.59 3 1.501A3.743 3.743 0 0 1 11.006 1h4.245a.75.75 0 0 1 .75.75v10.5a.75.75 0 0 1-.75.75h-4.507a2.25 2.25 0 0 0-1.591.659l-.622.621a.75.75 0 0 1-1.06 0l-.622-.621A2.25 2.25 0 0 0 5.258 13H.75a.75.75 0 0 1-.75-.75Zm7.251 10.324.004-5.073-.002-2.253A2.25 2.25 0 0 0 5 2.5H1.5v9h3.757c.723 0 1.425.256 1.994.574ZM8.755 4.75l-.004 7.322a3.752 3.752 0 0 1 1.992-.572H14.5v-9h-3.495a2.25 2.25 0 0 0-2.25 2.25Z"/>`,
};

function escapeXml(value) {
  return String(value).replace(/[<>&'"]/g, (char) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    '"': "&quot;",
    "'": "&apos;",
  })[char]);
}

function formatNumber(value) {
  return new Intl.NumberFormat("en-US").format(value ?? 0);
}

function calculateRank(stats) {
  const score =
    (stats.commits ?? 0) * 1 +
    (stats.prs ?? 0) * 3 +
    (stats.issues ?? 0) * 2 +
    (stats.stars ?? 0) * 4 +
    (stats.contributedTo ?? 0) * 5;

  if (score >= 2500) return { rank: "S", progress: 0.92 };
  if (score >= 1200) return { rank: "A+", progress: 0.82 };
  if (score >= 600) return { rank: "A", progress: 0.72 };
  if (score >= 250) return { rank: "B", progress: 0.56 };
  return { rank: "C", progress: 0.35 };
}

function svgCard(title, theme, content, extraDefs = "") {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg"
     width="${CARD_WIDTH}"
     height="${CARD_HEIGHT}"
     viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}"
     role="img"
     aria-label="${escapeXml(title)}">
  <title>${escapeXml(title)}</title>
  <defs>
    <style>
      .title { font: 700 19px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${theme.title}; }
      .row-label { font: 700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${theme.label}; }
      .row-value { font: 700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${theme.value}; font-variant-numeric: tabular-nums; }
      .rank-text { font: 700 26px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${theme.value}; }
      .lang-name { font: 400 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${theme.text}; }
      .lang-pct  { font: 400 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${theme.text}; font-variant-numeric: tabular-nums; }
      .empty-text { font: 400 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${theme.muted}; }
    </style>
    ${extraDefs}
  </defs>

  <rect x="0.5" y="0.5"
        width="${CARD_WIDTH - 1}"
        height="${CARD_HEIGHT - 1}"
        rx="12"
        fill="${theme.bg}"
        stroke="${theme.border}"/>

  <text x="24" y="38" class="title">${escapeXml(title)}</text>

  ${content}
</svg>`;
}

// ============================================================
// GitHub Statistics Card
// ============================================================

function renderStats(stats, year, theme, owner = OWNER) {
  const rows = [
    { icon: ICONS.star, label: "Total Stars Earned:", value: stats.stars },
    { icon: ICONS.commit, label: `Total Commits (${year}):`, value: stats.commits },
    { icon: ICONS.pr, label: "Total PRs:", value: stats.prs },
    { icon: ICONS.issue, label: "Total Issues:", value: stats.issues },
    {
      icon: ICONS.contributed,
      label: "Contributed to (last year):",
      value: stats.contributedTo ?? stats.repositories,
    },
  ];

  const rowsSvg = rows
    .map((row, index) => {
      const y = 74 + index * 29;
      return `
  <g transform="translate(24, ${y})">
    <g transform="translate(0, -11) scale(0.88)" fill="${theme.icon}">
      ${row.icon}
    </g>
    <text x="22" y="0" class="row-label">${escapeXml(row.label)}</text>
    <text x="326" y="0" text-anchor="end" class="row-value">${formatNumber(row.value)}</text>
  </g>`;
    })
    .join("");

  const { rank, progress } = calculateRank(stats);
  const radius = 36;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - Math.min(1, Math.max(0.05, progress)));

  const rankSvg = `
  <g transform="translate(408, 132)">
    <circle r="${radius}" fill="none" stroke="${theme.ringTrack}" stroke-width="6"/>
    <circle r="${radius}"
            fill="none"
            stroke="${theme.ringFill}"
            stroke-width="6"
            stroke-linecap="round"
            stroke-dasharray="${circumference.toFixed(2)}"
            stroke-dashoffset="${dashOffset.toFixed(2)}"
            transform="rotate(-90)"/>
    <text x="0" y="9" text-anchor="middle" class="rank-text">${escapeXml(rank)}</text>
  </g>`;

  return svgCard(
    `${owner || "GitHub"}'s GitHub Stats`,
    theme,
    `${rowsSvg}\n${rankSvg}`
  );
}

// ============================================================
// Most Used Languages Card
// ============================================================

function renderLanguages(languages, theme) {
  const total = languages.reduce((sum, lang) => sum + lang.bytes, 0);
  const top = languages.slice(0, 6).map((lang, index) => ({
    name: lang.name,
    bytes: lang.bytes,
    percent: total ? (lang.bytes / total) * 100 : 0,
    color: /^#[0-9a-f]{6}$/i.test(lang.color ?? "")
      ? lang.color
      : LANGUAGE_PALETTE[index % LANGUAGE_PALETTE.length],
  }));

  const otherPercent = total
    ? Math.max(0, 100 - top.reduce((sum, item) => sum + item.percent, 0))
    : 0;

  const segments = [
    ...top.map(({ percent, color }) => ({ percent, color })),
    ...(otherPercent > 0.005 ? [{ percent: otherPercent, color: theme.other }] : []),
  ];

  const barX = 24;
  const barY = 62;
  const barWidth = 432;
  const barHeight = 12;

  let offset = barX;
  const bars = segments
    .map((segment, index) => {
      const isLast = index === segments.length - 1;
      const rawWidth = (barWidth * segment.percent) / 100;
      const width = isLast ? Math.max(0, barX + barWidth - offset) : rawWidth + 0.5;
      const rect =
        rawWidth > 0
          ? `<rect x="${offset.toFixed(2)}" y="${barY}" width="${width.toFixed(2)}" height="${barHeight}" fill="${segment.color}"/>`
          : "";
      offset += rawWidth;
      return rect;
    })
    .join("");

  const legend = top.length
    ? top
        .map((lang, index) => {
          const column = index % 2;
          const row = Math.floor(index / 2);
          const x = 31 + column * 222;
          const y = 108 + row * 38;

          return `
  <g transform="translate(${x}, ${y})">
    <circle cx="0" cy="-5" r="6.5" fill="${lang.color}"/>
    <text x="17" y="0" class="lang-name">
      ${escapeXml(lang.name)} <tspan class="lang-pct">${lang.percent.toFixed(2)}%</tspan>
    </text>
  </g>`;
        })
        .join("")
    : `<text x="24" y="114" class="empty-text">No language data available</text>`;

  const clipDef = `
    <clipPath id="lang-bar-clip">
      <rect x="${barX}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="6"/>
    </clipPath>`;

  const content = `
  <rect x="${barX}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="6" fill="${theme.track}"/>
  <g clip-path="url(#lang-bar-clip)">
    ${bars}
  </g>
  ${legend}`;

  return svgCard("Most Used Languages", theme, content, clipDef);
}

// ============================================================
// File Output
// ============================================================

async function writeIfChanged(filename, content) {
  const file = join(OUTPUT_DIR, filename);

  try {
    if (await readFile(file, "utf8") === content) {
      return false;
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  // Atomic replacement.
  const temporaryFile = `${file}.tmp`;

  await writeFile(temporaryFile, content, "utf8");
  await rename(temporaryFile, file);

  return true;
}

// ============================================================
// Main
// ============================================================

async function main() {
  const now = new Date();
  const year = now.getUTCFullYear();

  const from = new Date(
    Date.UTC(year, 0, 1)
  ).toISOString();

  const to = now.toISOString();

  console.log("Generating GitHub statistics...");
  console.log(`Owner: ${OWNER}`);
  console.log(
    `Organizations: ${ORGANIZATIONS.join(", ") || "(none)"}`
  );

  // Fetch independent data concurrently.
  const [
    profileData,
    contributionsData,
    allRepositories,
  ] = await Promise.all([
    graphql(
      PROFILE_QUERY,
      { login: OWNER }
    ),

    graphql(
      CONTRIBUTIONS_QUERY,
      {
        login: OWNER,
        from,
        to,
      },
      CONTRIBUTIONS_TOKEN
    ),

    fetchRepositories(),
  ]);

  const profile = profileData.user;
  const contributions =
    contributionsData.user?.contributionsCollection;

  if (!profile || !contributions) {
    throw new Error(
      "Unable to fetch profile or contribution data"
    );
  }

  // Apply the same repository filter everywhere.
  const repositories =
    filterRepositories(allRepositories);

  // Language statistics only use included repositories.
  const languages =
    await fetchLanguageTotals(repositories);

  const stats = {
    repositories: repositories.length,

    stars: repositories.reduce(
      (sum, repo) => sum + repo.stargazerCount,
      0
    ),

    followers: profile.followers.totalCount,

    commits: contributions.totalCommitContributions,

    prs: contributions.totalPullRequestContributions,

    issues: contributions.totalIssueContributions,
  };

  console.log("\nStatistics:");
  console.log(JSON.stringify(stats, null, 2));

  await mkdir(OUTPUT_DIR, {
    recursive: true,
  });

  const files = {
    "stats-dark.svg": renderStats(
      stats,
      year,
      THEMES.dark
    ),

    "stats-light.svg": renderStats(
      stats,
      year,
      THEMES.light
    ),

    "languages-dark.svg": renderLanguages(
      languages,
      THEMES.dark
    ),

    "languages-light.svg": renderLanguages(
      languages,
      THEMES.light
    ),
  };

  const results = await Promise.all(
    Object.entries(files).map(
      ([name, content]) =>
        writeIfChanged(name, content)
    )
  );

  const changed = results.filter(Boolean).length;

  console.log(
    `\nGenerated ${Object.keys(files).length} SVG files.`
  );

  console.log(
    `Changed: ${changed}/${Object.keys(files).length}`
  );

  if (changed === 0) {
    console.log("All statistics are up to date.");
  }
}

main().catch((error) => {
  console.error("\nStatistics generation failed:");
  console.error(error);
  process.exitCode = 1;
});
