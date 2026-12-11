// Curated mood sections, creative search pool, and discovery helpers for YouTubePage.jsx.

export const YOUTUBE_MOOD_SECTIONS = [
  {
    id: "deep-dives",
    title: "Deep Dives & Essays",
    subtitle: "Long-form explainers, internet history, and rabbit holes",
    emoji: "🧠",
    accent: "#8b5cf6",
    queries: [
      "video essay internet mystery documentary",
      "science explainer documentary 4k",
      "engineering disasters breakdown",
      "math visualization intuitive explainer",
      "forgotten technology history documentary",
      "architecture megaprojects explained",
      "deep sea ocean mysteries documentary"
    ]
  },
  {
    id: "chill-beats",
    title: "Focus & Late-Night Audio",
    subtitle: "Lo-fi sessions, live sets, and ambient soundscapes",
    emoji: "🎧",
    accent: "#06b6d4",
    queries: [
      "lofi hip hop beats study session",
      "tokyo rain night jazz ambience",
      "synthwave retrowave driving mix",
      "npr tiny desk concert full session",
      "analog synthesizer live jam",
      "chill instrumental guitar acoustic set",
      "ambient space music focus 4k"
    ]
  },
  {
    id: "street-food",
    title: "Food & Street Markets",
    subtitle: "Night markets, chef techniques, and comfort recipes",
    emoji: "🍜",
    accent: "#f97316",
    queries: [
      "tokyo night market street food 4k",
      "japanese ramen chef handmade noodles",
      "michelin chef home cooking technique",
      "taiwan night market street food tour",
      "wood fired neapolitan pizza dough",
      "sourdough bread bakery morning routine",
      "korean street food sizzling grill"
    ]
  },
  {
    id: "scenic-drives",
    title: "Scenic Drives & Walks",
    subtitle: "4K POV road trips, trains, and rainy city strolls",
    emoji: "🚗",
    accent: "#10b981",
    queries: [
      "4k scenic drive swiss alps mountain pass",
      "kyoto rainy night walking tour 4k",
      "norway train ride winter fjords 4k",
      "pacific coast highway sunset drive 4k",
      "seoul neon city night walk binaural",
      "iceland ring road drone footage 4k",
      "amalfi coast summer drive pov"
    ]
  },
  {
    id: "tech-builds",
    title: "Builds & Engineering",
    subtitle: "DIY hardware, robotics, coding, and teardowns",
    emoji: "🛠️",
    accent: "#3b82f6",
    queries: [
      "custom mechanical keyboard build sound test",
      "diy robotics engineering project build",
      "retro computer restoration teardown",
      "restoring rusty vintage tools satisfying",
      "home lab server rack tour setup",
      "game engine programming from scratch",
      "electric car battery teardown engineering"
    ]
  },
  {
    id: "space-nature",
    title: "Space & Wild Earth",
    subtitle: "Cosmos visualizers, wildlife, and extreme weather",
    emoji: "🌌",
    accent: "#6366f1",
    queries: [
      "james webb space telescope discoveries 4k",
      "aurora borealis iceland timelapse 4k",
      "wildlife documentary national park 4k",
      "volcano eruption drone footage 4k",
      "black hole simulation astrophysics explained",
      "coral reef underwater macro 4k",
      "thunderstorm supercell timelapse 4k"
    ]
  },
  {
    id: "comedy-variety",
    title: "Laughs & Challenges",
    subtitle: "Stand-up, clever games, and absurd experiments",
    emoji: "🎭",
    accent: "#ec4899",
    queries: [
      "stand up comedy dry bar full set",
      "improv comedy games funny clips",
      "useless inventions funny engineering build",
      "geo guessr pro speedrun world",
      "chess grandmaster blitz commentary",
      "physics trick shots slow motion",
      "optical illusions mind bending explained"
    ]
  },
  {
    id: "crafts-art",
    title: "Art & Craftsmanship",
    subtitle: "Woodworking, miniature worlds, and traditional crafts",
    emoji: "🎨",
    accent: "#eab308",
    queries: [
      "japanese woodworking joinery no nails",
      "diorama miniature city realistic build",
      "oil painting landscape bob ross style",
      "pottery wheel throwing handmade ceramics",
      "blacksmith forging Damascus steel knife",
      "watercolor urban sketching timelapse",
      "watchmaking mechanical movement restoration"
    ]
  },
  {
    id: "gaming-speedruns",
    title: "Gaming & Speedruns",
    subtitle: "World record breakdowns, retro lore, and indie gems",
    emoji: "🎮",
    accent: "#ef4444",
    queries: [
      "speedrun world record history documentary",
      "retro video game soundtrack orchestral",
      "indie game development devlog journey",
      "minecraft mega base timelapse build",
      "racing simulator nurburgring onboard 4k",
      "video game level design analysis",
      "classic arcade cabinet restoration"
    ]
  }
];

export const CREATIVE_SEARCH_POOL = [
  "tokyo rainy night walking tour 4k",
  "swiss alps scenic train journey 4k",
  "japanese woodworking joinery satisfying",
  "james webb telescope deep space 4k",
  "npr tiny desk concert live session",
  "sourdough bakery early morning routine",
  "retro computer restoration clean up",
  "deep sea creatures bioluminescence 4k",
  "miniature cyberpunk diorama build",
  "engineering disasters explained documentary",
  "taiwan night market street food tour",
  "pacific coast highway sunset drive 4k",
  "mechanical watch restoration macro",
  "lofi hip hop rainy window beats",
  "black hole physics simulation explained",
  "neapolitan pizza wood fired oven",
  "norway fjords winter drone 4k",
  "custom mechanical keyboard thock build",
  "speedrun world record history explained",
  "kyoto autumn temples quiet walk",
  "analog synth ambient live performance",
  "vintage camera lens teardown repair",
  "korean street food night market 4k",
  "game engine coded from scratch",
  "iceland volcano lava drone 4k",
  "japanese ramen chef broth recipe",
  "synthwave night highway driving mix",
  "chess grandmaster brilliant sacrifices",
  "slow motion physics experiment 10000fps",
  "pottery wheel ceramics studio vlog",
  "forgotten retro tech documentary",
  "aurora borealis real time 4k",
  "espresso latte art champion workflow",
  "microscopic world pond water 4k",
  "video game music jazz arrangement",
  "urban sketching watercolor street scene",
  "diy solar off grid cabin build",
  "amalfi coast scenic road trip 4k",
  "formula 1 aerodynamics explained simply",
  "seoul cafe dessert baking process",
  "math visual proofs intuition",
  "abandoned theme parks history essay",
  "handmade acoustic guitar luthier build",
  "underwater coral reef diving 4k",
  "classic console hardware modding guide",
  "michelin star chef scrambled eggs",
  "seattle ferry rainy day ambience",
  "domino chain reaction world record",
  "origami complex paper folding timelapse",
  "spacewalk earth view from iss 4k",
  "stand up comedy crowd work highlights",
  "geoguessr impossible rural guesses",
  "blacksmith forging chef knife process",
  "japanese convenience store food tour",
  "cybersecurity capture the flag walkthrough",
  "historic sailing ships maritime documentary",
  "piano improvisation studio ghibli medley",
  "glass blowing vase artisan workshop",
  "desert night sky milky way timelapse",
  "architecture tiny japanese house tour",
  "rusty antique tool restoration ASMR",
  "binaural rain thunder forest cabin",
  "indie game pixel art animation tutorial",
  "bangkok river boat street food",
  "rocket engine static fire test 4k",
  "vinyl record pressing factory tour",
  "lego technic working gearbox build",
  "modern skyscraper wind engineering",
  "italian pasta nonna handmade tutorial",
  "film photography darkroom printing process",
  "drone racing fpv mountain ridge",
  "classical violin solo live concert",
  "ancient roman engineering documentary",
  "minimalist desk setup tour productivity",
  "wildlife snow leopard mountains 4k",
  "home barista pour over coffee guide",
  "subway transit map design explained",
  "3d printing functional robotics arm",
  "paris morning bakery walk 4k",
  "ocean waves cliffside storm 4k",
  "stop motion clay animation behind scenes",
  "electric motorcycle custom cafe racer",
  "bonsai tree shaping masterclass",
  "calligraphy fountain pen ink review",
  "bioluminescent beach waves night 4k",
  "medieval castle siege history explained",
  "vinyl jazz cafe tokyo ambience",
  "kinetic sculpture wooden gears build"
];

const WILDCARD_MOODS = [
  "cozy",
  "midnight",
  "vintage",
  "futuristic",
  "cinematic",
  "minimalist",
  "hidden",
  "satisfying",
  "rainy",
  "ambient"
];

const WILDCARD_TOPICS = [
  "tokyo street walk",
  "woodworking joinery",
  "space documentary",
  "synthesizer jam",
  "ramen cooking",
  "mountain train ride",
  "robotics build",
  "architecture tour",
  "jazz piano session",
  "ocean wildlife"
];

const WILDCARD_FORMATS = [
  "4k",
  "live session",
  "behind the scenes",
  "timelapse",
  "documentary",
  "breakdown",
  "ambience",
  "workshop"
];

function pickOne(list, rng = Math.random) {
  if (!list.length) return "";
  const r = Number(rng());
  const clamped = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0;
  return list[Math.floor(clamped * list.length)];
}

export function generateWildcardSearch(rng = Math.random) {
  const mood = pickOne(WILDCARD_MOODS, rng);
  const topic = pickOne(WILDCARD_TOPICS, rng);
  const format = pickOne(WILDCARD_FORMATS, rng);
  return `${mood} ${topic} ${format}`.trim();
}

export function pickRandomSearch(exclude = "", rng = Math.random) {
  const excluded = String(exclude || "").trim().toLowerCase();
  const r = Number(rng());
  if (Number.isFinite(r) && r < 0.2) {
    const wild = generateWildcardSearch(rng);
    if (wild.toLowerCase() !== excluded) return wild;
  }

  const candidates = CREATIVE_SEARCH_POOL.filter((q) => q.toLowerCase() !== excluded);
  const pool = candidates.length > 0 ? candidates : CREATIVE_SEARCH_POOL;
  return pickOne(pool, rng);
}

export function pickRandomSuggestedSearches(count = 9, exclude = [], rng = Math.random) {
  const target = Math.max(0, Number(count) || 0);
  if (target === 0) return [];
  const excludedSet = new Set(
    (Array.isArray(exclude) ? exclude : [exclude])
      .filter(Boolean)
      .map((q) => String(q).trim().toLowerCase())
  );

  const pool = CREATIVE_SEARCH_POOL.filter((q) => !excludedSet.has(q.toLowerCase()));
  const copy = [...pool];
  for (let i = copy.length - 1; i > 0; i--) {
    const r = Number(rng());
    const clamped = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0;
    const j = Math.floor(clamped * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }

  return copy.slice(0, target);
}

export function pickQueryForSection(sectionId, exclude = "", rng = Math.random) {
  const section = YOUTUBE_MOOD_SECTIONS.find((s) => s.id === sectionId);
  if (!section || !Array.isArray(section.queries) || section.queries.length === 0) {
    return pickRandomSearch(exclude, rng);
  }
  const excluded = String(exclude || "").trim().toLowerCase();
  const candidates = section.queries.filter((q) => q.toLowerCase() !== excluded);
  const pool = candidates.length > 0 ? candidates : section.queries;
  return pickOne(pool, rng);
}

export function pickInitialShelves(count = 3, rng = Math.random) {
  const target = Math.max(0, Math.min(YOUTUBE_MOOD_SECTIONS.length, Number(count) || 0));
  const copy = [...YOUTUBE_MOOD_SECTIONS];
  for (let i = copy.length - 1; i > 0; i--) {
    const r = Number(rng());
    const clamped = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0;
    const j = Math.floor(clamped * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, target).map((section) => ({
    ...section,
    activeQuery: pickQueryForSection(section.id, "", rng)
  }));
}

export const SHORTS_DISCOVERY_POOL = [
  "viral comedy skits shorts",
  "mind blowing science facts shorts",
  "quick street food cooking shorts",
  "satisfying crafts woodwork shorts",
  "tech gadgets cool inventions shorts",
  "insane sports highlights shorts",
  "car builds supercars exhaust shorts",
  "optical illusions brain teasers shorts",
  "life hacks clever tips shorts",
  "funny pets dogs cats shorts",
  "movie details trivia shorts",
  "space astronomy facts shorts",
  "diy engineering mini projects shorts",
  "magic tricks revealed shorts",
  "guitar piano music covers shorts",
  "stand up comedy crowd work shorts",
  "retro gaming nostalgia clips shorts",
  "nature wildlife rare moments shorts",
  "japanese street food tokyo shorts",
  "mechanical keyboard sound test shorts",
  "physics experiments slow motion shorts",
  "impossible trick shots shorts",
  "history facts you didnt know shorts",
  "coffee espresso latte art shorts",
  "fitness calisthenics skills shorts",
  "drone fpv cinematic flights shorts",
  "drawing art timelapse shorts",
  "cooking chef knife skills shorts",
  "coding developer humor shorts",
  "lego clever builds shorts"
];

export function pickRandomShortsQuery(exclude = [], rng = Math.random) {
  const excludedSet = new Set(
    (Array.isArray(exclude) ? exclude : [exclude])
      .filter(Boolean)
      .map((q) => String(q).trim().toLowerCase())
  );
  const candidates = SHORTS_DISCOVERY_POOL.filter(
    (q) => !excludedSet.has(q.toLowerCase())
  );
  const pool = candidates.length > 0 ? candidates : SHORTS_DISCOVERY_POOL;
  return pickOne(pool, rng);
}

const TAILORED_SHELF_ACCENTS = [
  "#8b5cf6",
  "#06b6d4",
  "#f97316",
  "#10b981",
  "#3b82f6",
  "#ec4899"
];

export function shuffleArray(items, rng = Math.random) {
  if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? [...items] : [];
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const r = Number(rng());
    const clamped = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0;
    const j = Math.floor(clamped * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// Build personalized discovery shelves from user creators, topics & recent searches,
// filling remaining slots with randomized mood sections.
export function buildTailoredShelves({
  seedCreators = [],
  seedTopics = [],
  recentSearches = [],
  count = 3,
  rng = Math.random
} = {}) {
  const target = Math.max(0, Number(count) || 0);
  if (target === 0) return [];

  const shelves = [];
  const usedQueries = new Set();

  const cleanUnique = (list) => {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(list) ? list : []) {
      const clean = String(raw || "").trim();
      const key = clean.toLowerCase();
      if (!clean || seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
    return out;
  };

  const creators = shuffleArray(cleanUnique(seedCreators), rng);
  const topics = shuffleArray(cleanUnique([...seedTopics, ...recentSearches]), rng);

  const creatorVariants = (creator) => [
    `${creator} latest`,
    `${creator} best videos`,
    `${creator} deep dive`,
    `${creator} full video`,
    creator
  ];

  const topicVariants = (topic) => [
    topic,
    `${topic} documentary`,
    `${topic} explained`,
    `${topic} breakdown`,
    `${topic} review`
  ];

  // Add up to 2 creator/topic tailored shelves first
  const maxTailored = Math.min(target, 2);
  let accentIdx = 0;

  if (creators.length > 0 && shelves.length < maxTailored) {
    const creator = creators[0];
    const queryPool = creatorVariants(creator);
    const activeQuery = pickOne(queryPool, rng);
    usedQueries.add(activeQuery.toLowerCase());
    shelves.push({
      id: `tailored-creator-${creator.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      title: `More from ${creator}`,
      subtitle: "Based on creators you follow & watch",
      emoji: "✨",
      accent: TAILORED_SHELF_ACCENTS[accentIdx++ % TAILORED_SHELF_ACCENTS.length],
      activeQuery,
      queryPool,
      isTailored: true
    });
  }

  if (topics.length > 0 && shelves.length < maxTailored) {
    const topic = topics[0];
    const queryPool = topicVariants(topic);
    const activeQuery = pickOne(queryPool, rng);
    if (!usedQueries.has(activeQuery.toLowerCase())) {
      usedQueries.add(activeQuery.toLowerCase());
      shelves.push({
        id: `tailored-topic-${topic.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        title: `Because you like ${topic}`,
        subtitle: "Picked from your recent interests & history",
        emoji: "🎯",
        accent: TAILORED_SHELF_ACCENTS[accentIdx++ % TAILORED_SHELF_ACCENTS.length],
        activeQuery,
        queryPool,
        isTailored: true
      });
    }
  } else if (creators.length > 1 && shelves.length < maxTailored) {
    const creator = creators[1];
    const queryPool = creatorVariants(creator);
    const activeQuery = pickOne(queryPool, rng);
    if (!usedQueries.has(activeQuery.toLowerCase())) {
      usedQueries.add(activeQuery.toLowerCase());
      shelves.push({
        id: `tailored-creator-${creator.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        title: `Spotlight: ${creator}`,
        subtitle: "From your subscriptions & watch history",
        emoji: "🔥",
        accent: TAILORED_SHELF_ACCENTS[accentIdx++ % TAILORED_SHELF_ACCENTS.length],
        activeQuery,
        queryPool,
        isTailored: true
      });
    }
  }

  // Fill remaining slots with randomized mood shelves for discovery variety
  if (shelves.length < target) {
    const moodPicks = pickInitialShelves(target - shelves.length, rng);
    shelves.push(...moodPicks);
  }

  return shelves.slice(0, target);
}

// Build randomized suggestion chips blending user interests with creative discovery ideas.
export function buildPersonalizedSuggestions({
  seedCreators = [],
  seedTopics = [],
  recentSearches = [],
  count = 9,
  exclude = [],
  rng = Math.random
} = {}) {
  const target = Math.max(0, Number(count) || 0);
  if (target === 0) return [];

  const excludedSet = new Set(
    (Array.isArray(exclude) ? exclude : [exclude])
      .filter(Boolean)
      .map((q) => String(q).trim().toLowerCase())
  );

  const personalCandidates = [];
  const seen = new Set(excludedSet);
  const addPersonal = (raw) => {
    const clean = String(raw || "").trim();
    const key = clean.toLowerCase();
    if (!clean || clean.length < 2 || seen.has(key)) return;
    seen.add(key);
    personalCandidates.push(clean);
  };

  for (const topic of shuffleArray(seedTopics, rng)) addPersonal(topic);
  for (const creator of shuffleArray(seedCreators, rng)) addPersonal(creator);
  for (const term of shuffleArray(recentSearches, rng)) addPersonal(term);

  const maxPersonal = Math.min(personalCandidates.length, Math.ceil(target * 0.65));
  const pickedPersonal = shuffleArray(personalCandidates, rng).slice(0, maxPersonal);

  const neededDiscovery = Math.max(0, target - pickedPersonal.length);
  const discoveryPicks =
    neededDiscovery > 0
      ? pickRandomSuggestedSearches(
          neededDiscovery,
          [...Array.from(excludedSet), ...pickedPersonal],
          rng
        )
      : [];

  return shuffleArray([...pickedPersonal, ...discoveryPicks], rng).slice(0, target);
}
