// Pure language detection & English filtering helpers for YouTube videos and Shorts.

const IGNORED_LANG_CODES = new Set(["", "und", "zxx", "mul"]);

// High-confidence non-English explicit title/tag markers (dubs, subs, language labels).
const NON_ENGLISH_TAG_REGEX =
  /\b(in\s+hindi|hindi\s+dubbed|hindi\s+movie|hindi\s+comedy|en\s+espa[ñn]ol|sub\s+espa[ñn]ol|sub\s+esp|latino\s+hd|dublado|legendado|em\s+portugu[êe]s|en\s+fran[çc]ais|vostfr|auf\s+deutsch|sub\s+ita|in\s+italiano|t[üu]rk[çc]e\s+dublaj|t[üu]rk[çc]e\s+altyaz[ıi]|bahasa\s+indonesia|sub\s+indo|vietsub|thuy[ếe]t\s+minh|tamil\s+dubbed|telugu\s+dubbed|urdu\s+dubbed|tagalog\s+dubbed)\b/i;

// Characters that strongly indicate non-English Latin-script languages
// (Spanish inverted punct, German ß, Turkish ğ/ş/ı/İ, Polish/Czech/Romanian, Vietnamese).
const STRONG_NON_ENGLISH_CHAR_REGEX =
  /[¿¡ßğşışİłńśźżćęąőűșțčřěůđăơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỷỹỵ]/g;

// General Latin diacritics (some appear in English loanwords like café, résumé, Pokémon).
const GENERAL_DIACRITIC_CHAR_REGEX = /[áàâäãåçéèêëíìîïñóòôöõúùûüýÿ]/gi;
const GENERAL_DIACRITIC_TEST_REGEX = /[áàâäãåçéèêëíìîïñóòôöõúùûüýÿ]/i;

// Unambiguous non-English words across the most common Latin-script languages on YouTube.
// Carefully vetted to exclude standard English words and common loanwords.
const NON_ENGLISH_WORDS = new Set([
  // Spanish
  "que", "qué", "para", "como", "cómo", "pero", "más", "esto", "esta", "está", "están",
  "estos", "estas", "ese", "esa", "todo", "todos", "toda", "todas", "muy", "cuando",
  "cuándo", "donde", "dónde", "porque", "porqué", "quien", "quién", "hacer", "puede",
  "puedes", "tiene", "tienen", "estoy", "hola", "gracias", "mejor", "mejores", "peor",
  "peores", "nunca", "siempre", "ahora", "aquí", "aqui", "también", "tambien", "después",
  "despues", "antes", "nuevo", "nueva", "nuevos", "nuevas", "vida", "mundo", "tiempo",
  "día", "días", "dias", "noche", "casa", "gente", "cosa", "cosas", "vídeo", "mira",
  "miren", "increíble", "increible", "divertido", "risa", "chistoso", "comida", "callejera",
  "cocina", "receta", "español", "espanol", "perro", "gato", "niño", "niña", "hombre",
  "mujer", "amigos", "familia", "broma", "bromas", "reto", "retos", "truco", "trucos",
  "historia", "película", "pelicula", "canción", "cancion", "música", "musica", "juego",
  "juegos", "coche", "fútbol", "futbol", "capítulo", "capitulo", "episodio", "completo",
  "completa", "subtitulado", "doblado", "reacción", "reaccion", "resumen", "explicado",
  "verdad", "secreto", "secretos", "locura", "momentos", "pasó", "pasa", "hizo", "hice",
  "fue", "del", "los", "las", "una", "unos", "unas", "por", "sobre", "entre", "hasta",
  "desde", "hacia", "aunque", "mientras", "nada", "nadie", "alguien", "algo", "cada",
  "otro", "otra", "otros", "otras", "mismo", "misma", "poco", "mucho", "muchos", "muchas",
  "tanto", "quiere", "quiero", "sabes", "sabías", "sabias", "creer", "voy", "vamos",
  "eres", "soy", "somos", "estaba", "tengo", "tienes", "había", "habia", "hablar", "decir",
  "dijo", "haciendo", "vuelan", "aviones", "secreta",

  // Portuguese
  "não", "nao", "você", "voce", "vocês", "voces", "isso", "isto", "aquele", "aquela",
  "muito", "muita", "muitos", "muitas", "mais", "menos", "então", "entao", "quem", "qual",
  "quais", "fazer", "fazendo", "feito", "podem", "têm", "estão", "estao", "estou", "olá",
  "obrigado", "obrigada", "melhor", "melhores", "agora", "depois", "tudo", "coisa",
  "coisas", "pessoas", "hoje", "ontem", "amanhã", "amanha", "noite", "incrível", "incrivel",
  "engraçado", "engracado", "engraçados", "receita", "brasil", "brasileiro", "português",
  "portugues", "cachorro", "criança", "crianca", "mulher", "homem", "família", "pegadinha",
  "desafio", "truque", "truques", "história", "filme", "carro", "carros", "futebol",
  "episódio", "dublado", "legendado", "reação", "reacao", "verdade", "segredo", "segredos",
  "impossível", "impossivel", "loucura", "aconteceu", "acontece", "ficou", "fiquei", "são",
  "sao", "das", "dos", "uma", "umas", "uns", "pelos", "pelas", "pelo", "pela", "sem",
  "até", "ainda", "ninguém", "ninguem", "alguém", "alguem", "outro", "outra", "outros",
  "outras", "mesmo", "mesma", "pouco", "quero", "quer", "sabe", "sabia", "olhem", "olha",
  "veja", "vejam", "sou", "tinha", "tenho", "disse", "fala", "falou", "acreditar",

  // French
  "les", "des", "une", "dans", "avec", "sur", "tout", "tous", "toute", "toutes", "mais",
  "comme", "aussi", "bien", "très", "tres", "fait", "faire", "peut", "peux", "sont",
  "suis", "êtes", "etes", "était", "etait", "avoir", "être", "etre", "cette", "cet", "ces",
  "notre", "votre", "leur", "leurs", "qui", "quoi", "quand", "pourquoi", "jamais",
  "toujours", "maintenant", "ici", "après", "apres", "avant", "nouveau", "nouvelle",
  "monde", "jours", "nuit", "maison", "gens", "chose", "choses", "incroyable", "drôle",
  "drole", "recette", "français", "francais", "chien", "enfant", "femme", "homme", "amis",
  "famille", "blague", "défi", "defi", "astuce", "astuces", "histoire", "musique",
  "voiture", "épisode", "complet", "française", "francaise", "réaction", "vérité",
  "meilleur", "meilleurs", "regardez", "regarde", "voici", "voilà", "bonjour", "merci",
  "salut", "chez", "depuis", "pendant", "sans", "sous", "donc", "alors", "encore", "rien",
  "personne", "autre", "autres", "même", "beaucoup", "peu", "veux", "veut", "sais",
  "savait", "voir", "aller", "vais", "allons", "vraiment", "seulement", "parce", "japonais",

  // German
  "das", "und", "nicht", "ist", "sind", "waren", "ein", "eine", "einen", "einem", "einer",
  "ich", "wir", "ihr", "sie", "mich", "dich", "sich", "uns", "euch", "mein", "dein",
  "sein", "unser", "euer", "für", "fuer", "auf", "aus", "bei", "nach", "über", "ueber",
  "unter", "zwischen", "durch", "gegen", "ohne", "aber", "oder", "denn", "weil", "wenn",
  "dass", "wie", "wer", "warum", "wann", "welche", "welcher", "welches", "auch", "noch",
  "schon", "immer", "nie", "jetzt", "hier", "dort", "sehr", "viel", "viele", "mehr",
  "alle", "alles", "nichts", "etwas", "andere", "dieser", "diese", "dieses", "jeder",
  "jede", "jedes", "kann", "kannst", "können", "koennen", "muss", "müssen", "muessen",
  "wollen", "soll", "haben", "hast", "hatte", "wird", "werden", "wurde", "machen", "macht",
  "gemacht", "gehen", "geht", "sehen", "sieht", "kommen", "kommt", "sagen", "sagt",
  "wissen", "weiß", "weiss", "gibt", "geben", "leben", "welt", "zeit", "heute", "morgen",
  "nacht", "jahr", "jahre", "menschen", "leute", "frau", "mann", "kinder", "hund", "katze",
  "essen", "kochen", "rezept", "deutsch", "deutschland", "lustig", "krass", "unglaublich",
  "verrückt", "verrueckt", "beste", "besten", "neu", "neue", "neues", "folge", "erklärt",
  "erklaert", "wahrheit", "geheimnis", "schau", "guck", "hallo", "danke", "bitte",
  "funktioniert",

  // Italian
  "che", "sono", "della", "delle", "dello", "degli", "nella", "nelle", "nello", "negli",
  "alla", "alle", "allo", "agli", "dalla", "dalle", "questo", "questa", "questi", "queste",
  "quello", "quella", "quelli", "quelle", "tutto", "tutti", "tutta", "tutte", "molto",
  "molti", "molte", "più", "piu", "anche", "ancora", "sempre", "adesso", "qui", "dopo",
  "prima", "nuovo", "nuova", "nuovi", "nuove", "mondo", "tempo", "giorno", "giorni",
  "notte", "vita", "persone", "incredibile", "divertente", "ricetta", "cucina", "italiano",
  "italiana", "italia", "gatto", "bambino", "donna", "uomo", "amici", "famiglia",
  "scherzo", "sfida", "trucco", "trucchi", "storia", "canzone", "gioco", "giochi",
  "macchina", "calcio", "spiegato", "verità", "verita", "segreto", "impossibile",
  "migliore", "migliori", "guarda", "guardate", "ecco", "ciao", "grazie", "perché",
  "perche", "quando", "dove", "senza", "sopra", "sotto", "verso", "quindi", "allora",
  "niente", "nessuno", "qualcuno", "qualcosa", "altro", "altra", "altri", "altre",
  "stesso", "stessa", "voglio", "vuole", "sapevi", "vedere", "andare", "vado", "andiamo",
  "siamo", "erano", "aveva", "fatto", "può", "puoi", "possono", "hanno",

  // Indonesian / Malay
  "yang", "tidak", "ini", "itu", "dengan", "untuk", "dari", "pada", "adalah", "akan",
  "bisa", "sudah", "belum", "juga", "sangat", "lebih", "paling", "semua", "banyak",
  "sedikit", "hanya", "cuma", "saja", "masih", "selalu", "pernah", "bukan", "jangan",
  "kalau", "jika", "karena", "sebab", "tetapi", "tapi", "atau", "seperti", "ketika",
  "saat", "waktu", "dimana", "kenapa", "mengapa", "bagaimana", "siapa", "berapa", "aku",
  "kamu", "kami", "kita", "mereka", "saya", "anda", "orang", "anak", "bapak", "ibu",
  "teman", "keluarga", "rumah", "dunia", "hidup", "hari", "malam", "tahun", "besar",
  "kecil", "bagus", "keren", "lucu", "banget", "sekali", "makanan", "masak", "resep",
  "kucing", "anjing", "mobil", "bola", "cerita", "lagu", "musik", "rahasia", "fakta",
  "ternyata", "begini", "begitu", "lihat", "tonton", "buat", "bikin", "gila", "heboh",
  "parah", "ngakak", "kocak", "seru", "mantap", "bgt", "gak", "udh", "udah", "enak",
  "goreng", "mie",

  // Turkish
  "bir", "için", "icin", "ile", "ama", "fakat", "ancak", "çünkü", "cunku", "neden",
  "nasıl", "nasil", "nerede", "zaman", "şimdi", "simdi", "sonra", "önce", "çok", "cok",
  "daha", "hiç", "hic", "bazı", "bazi", "tüm", "tum", "bütün", "butun", "hepsi", "şey",
  "sey", "insan", "insanlar", "hayat", "dünya", "dunya", "gün", "gece", "yıl", "yil",
  "yeni", "eski", "büyük", "buyuk", "küçük", "kucuk", "güzel", "guzel", "iyi", "kötü",
  "kotu", "komik", "inanılmaz", "inanilmaz", "yemek", "tarif", "tarifi", "türk", "türkiye",
  "turkiye", "kedi", "köpek", "kopek", "çocuk", "cocuk", "kadın", "kadin", "erkek",
  "arkadaş", "aile", "şaka", "saka", "hikaye", "müzik", "muzik", "şarkı", "oyun", "araba",
  "bölüm", "bolum", "izle", "izleyin", "bakın", "yapma", "yapımı", "yapimi", "oldu",
  "oluyor", "yok", "değil", "degil", "siz", "onlar", "benim", "senin", "bizim", "gerçek",
  "gercek", "sır", "imkansız",

  // Hinglish / Romanized Hindi & Urdu
  "kya", "hai", "hain", "nahi", "nahin", "liye", "kuch", "bahut", "kaise", "kyun",
  "kyunki", "kaun", "kahan", "agar", "lekin", "phir", "abhi", "yahan", "wahan", "sabse",
  "mera", "meri", "mere", "tera", "teri", "tere", "tum", "tumhara", "humara", "aap",
  "aapka", "unka", "unki", "isko", "usko", "wala", "wali", "wale", "karo", "karna",
  "karne", "karke", "kiya", "kiye", "hota", "hoti", "hote", "hua", "hui", "hue", "dekho",
  "dekha", "dekhi", "dekhe", "dekhna", "dekhkar", "batao", "bataya", "jao", "jaane",
  "gaya", "gayi", "gaye", "aaya", "aayi", "aaye", "bhai", "yaar", "dost", "dosto",
  "doston", "ladki", "ladka", "logon", "duniya", "zindagi", "raat", "ghar", "paise",
  "paisa", "khana", "banao", "banaya", "banane", "tarika", "hindi", "urdu", "bharat",
  "desh", "gaana", "kahani", "mazak", "maza", "hasna", "hasi", "padhai", "shaadi",
  "pyaar", "pyar", "baat", "sach", "jhooth", "khatarnak", "jabardast", "kamaal", "bawal",
  "gazab", "bechara", "chota", "bada", "naya", "purana", "accha", "acha", "bura", "theek",
  "thik", "samajh", "pata", "chala", "suno", "bolo", "bola", "boli", "mila", "mili",
  "pehle", "baad", "saath", "bina", "upar", "neeche", "andar", "bahar", "sirf", "bilkul",
  "zaroor", "shayad", "hamesha", "kabhi", "waqt", "samay", "saal",

  // Vietnamese
  "không", "của", "những", "được", "người", "trong", "với", "một", "này", "cho", "khi",
  "như", "rất", "làm", "cách", "tiếng", "việt", "hài", "phim", "nhạc", "món", "tại",
  "nhà", "ngon", "siêu", "bánh",

  // Dutch
  "niet", "zijn", "voor", "maar", "ook", "nog", "naar", "bij", "uit", "aan", "deze",
  "waar", "waarom", "wanneer", "alleen", "niets", "iets", "veel", "echt", "goed", "leuk",
  "grappig", "nederlands", "kijken", "maken", "hebben", "worden", "kunnen", "moeten",
  "willen", "wereld", "vandaag", "huis",

  // Polish
  "jest", "się", "jak", "tak", "dla", "czy", "już", "juz", "tylko", "bardzo", "wszystko",
  "można", "mozna", "przez", "przed", "przy", "nad", "bez", "oraz", "który", "ktory",
  "która", "ktora", "które", "ktore", "tego", "tej", "tym", "tutaj", "teraz", "zawsze",
  "nigdy", "dlaczego", "kiedy", "gdzie", "kto", "polski", "polska", "śmieszne", "smieszne",
  "muzyka", "jedzenie", "przepis", "zobacz", "zrobić", "zrobic", "życie", "zycie", "świat",
  "swiat", "ludzie", "dzień", "dzien", "noc"
]);

// Common English words used to balance ambiguous/borrowed words in English titles.
const ENGLISH_WORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "have", "has", "had", "are", "was",
  "were", "been", "being", "will", "would", "could", "should", "what", "when", "where",
  "why", "how", "who", "which", "your", "you", "our", "their", "they", "them", "she",
  "her", "his", "him", "its", "not", "but", "out", "into", "about", "over", "after",
  "before", "between", "through", "under", "again", "then", "here", "there", "all", "any",
  "both", "each", "few", "more", "most", "other", "some", "such", "only", "own", "same",
  "than", "too", "very", "just", "can", "dont", "doesnt", "didnt", "wont", "cant", "isnt",
  "arent", "youre", "theyre", "thats", "whats", "heres", "theres", "hows", "best", "worst",
  "top", "new", "old", "first", "last", "every", "never", "always", "still", "really",
  "actually", "make", "making", "made", "build", "building", "built", "watch", "watching",
  "try", "trying", "tried", "get", "getting", "got", "know", "think", "want", "need",
  "look", "looking", "found", "find", "explained", "review", "breakdown", "documentary",
  "tutorial", "guide", "walkthrough", "tour", "drive", "walk", "walking", "night",
  "morning", "day", "days", "year", "years", "time", "world", "life", "people", "things",
  "thing", "stuff", "way", "work", "working", "works", "inside", "behind", "scenes",
  "story", "history", "science", "physics", "math", "space", "earth", "food", "street",
  "cooking", "recipe", "chef", "kitchen", "eating", "music", "live", "session", "concert",
  "sound", "beats", "study", "focus", "rain", "rainy", "game", "games", "gaming",
  "speedrun", "record", "comedy", "funny", "hilarious", "prank", "challenge", "experiment",
  "facts", "tips", "tricks", "hacks", "skills", "woodworking", "restoration", "teardown",
  "custom", "engine", "battery", "robot", "robotics", "coding", "programming", "project",
  "diy", "amazing", "insane", "crazy", "satisfying", "mind", "blowing", "secret", "secrets",
  "hidden", "forgotten", "true", "real", "fake", "part", "full", "episode", "clip",
  "clips", "official", "english", "test", "flight", "deep", "dive", "vs", "ever", "most",
  "using", "without", "one", "two", "three", "four", "five", "ten", "hundred", "million",
  "billion", "hours", "minutes", "seconds", "house", "home", "car", "cars", "train",
  "city", "market", "ocean", "mountain", "water", "fire", "coffee", "pizza", "bread",
  "ramen", "noodles", "dog", "dogs", "cat", "cats", "man", "woman", "guy", "kids", "friends"
]);

function stripUrlsAndHashtags(text) {
  return String(text || "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/#[\p{L}\p{N}_-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function countLetterScripts(text) {
  const letters = String(text || "").match(/\p{L}/gu) || [];
  const latin = String(text || "").match(/\p{Script=Latin}/gu) || [];
  const total = letters.length;
  const latinCount = latin.length;
  const nonLatinCount = total - latinCount;
  return { total, latinCount, nonLatinCount };
}

export function hasNonLatinScript(text) {
  const { total, nonLatinCount } = countLetterScripts(text);
  return total > 0 && nonLatinCount >= 2 && nonLatinCount / total >= 0.25;
}

function tokenizeLatinWords(text) {
  const cleaned = String(text || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{Script=Latin}]+/gu, " ")
    .trim();
  if (!cleaned) return [];
  return cleaned.split(/\s+/).filter((w) => w.length >= 2);
}

export function isExplicitEnglishLangCode(langCode) {
  const clean = String(langCode || "").trim().toLowerCase();
  if (!clean || IGNORED_LANG_CODES.has(clean)) return null;
  if (clean === "en" || clean.startsWith("en-") || clean.startsWith("en_")) return true;
  return false;
}

export function isLikelyEnglishText(text, { allowShortNeutral = true } = {}) {
  const raw = String(text || "").trim();
  if (!raw) return allowShortNeutral;

  if (NON_ENGLISH_TAG_REGEX.test(raw)) {
    return false;
  }

  // Evaluate core text without #hashtags so non-English Shorts spamming "#shorts #viral #comedy"
  // are judged on their actual title text first.
  const core = stripUrlsAndHashtags(raw);
  const target = core.length >= 2 ? core : raw;

  const { total, latinCount, nonLatinCount } = countLetterScripts(target);
  if (total > 0) {
    if (latinCount === 0) return false;
    if (nonLatinCount >= 3 && nonLatinCount / total >= 0.2) return false;
    if (nonLatinCount >= 2 && total <= 6) return false;
  }

  // Inverted Spanish punctuation is a near-100% non-English marker
  if (/[¿¡]/.test(target)) {
    return false;
  }

  const words = tokenizeLatinWords(target);
  if (words.length === 0) {
    return allowShortNeutral;
  }

  let englishHits = 0;
  let foreignHits = 0;
  for (const w of words) {
    if (ENGLISH_WORDS.has(w)) englishHits++;
    if (NON_ENGLISH_WORDS.has(w)) foreignHits++;
  }

  const strongChars = (target.match(STRONG_NON_ENGLISH_CHAR_REGEX) || []).length;
  const generalDiacritics = (target.match(GENERAL_DIACRITIC_CHAR_REGEX) || []).length;
  const wordsWithDiacritics = words.filter((w) => GENERAL_DIACRITIC_TEST_REGEX.test(w)).length;

  // Strong non-English diacritics/letters (Vietnamese, Turkish, German ß, Polish, etc.)
  if (strongChars >= 2 && englishHits === 0) return false;
  if (strongChars >= 1 && (foreignHits >= 1 || (englishHits === 0 && words.length <= 5))) {
    return false;
  }

  // Multiple words with Latin diacritics and no English evidence (e.g. Spanish/Portuguese/French)
  if (wordsWithDiacritics >= 2 && englishHits === 0) return false;
  if (generalDiacritics >= 3 && englishHits === 0) return false;

  // Word-level language comparison
  if (foreignHits >= 2 && foreignHits > englishHits) return false;
  if (foreignHits >= 1 && englishHits === 0 && words.length <= 5) return false;

  return true;
}

export function isLikelyEnglishVideo(item) {
  if (!item || typeof item !== "object") return false;

  // 1. Trust explicit YouTube API / yt-dlp language metadata when provided
  const langCandidates = [item.defaultAudioLanguage, item.defaultLanguage, item.language];
  for (const code of langCandidates) {
    const verdict = isExplicitEnglishLangCode(code);
    if (verdict === false) return false;
    if (verdict === true) {
      // Still reject if title is overwhelmingly non-Latin script (mislabeled uploads)
      const coreTitle = stripUrlsAndHashtags(item.title || "");
      const { total, nonLatinCount } = countLetterScripts(coreTitle);
      if (total >= 4 && nonLatinCount / total >= 0.5) return false;
      return true;
    }
  }

  const title = String(item.title || "").trim();
  const author = String(item.author || item.channel || "").trim();

  // 2. Check video title
  if (!isLikelyEnglishText(title)) {
    return false;
  }

  // 3. Check channel/author script when title is very short/ambiguous or lacks English words
  if (author) {
    const authorScripts = countLetterScripts(author);
    const authorIsNonLatin =
      authorScripts.total >= 2 &&
      authorScripts.nonLatinCount >= 2 &&
      authorScripts.nonLatinCount / authorScripts.total >= 0.45;

    if (authorIsNonLatin) {
      const coreTitle = stripUrlsAndHashtags(title);
      const titleWords = tokenizeLatinWords(coreTitle);
      const englishTitleHits = titleWords.filter((w) => ENGLISH_WORDS.has(w)).length;
      if (titleWords.length < 3 || englishTitleHits < 2) {
        return false;
      }
    }
  }

  return true;
}

export function filterEnglishVideos(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  return items.filter((item) => isLikelyEnglishVideo(item));
}

export function parseEnglishOnlyParam(params) {
  if (!params || typeof params.get !== "function") return false;
  const lang = String(params.get("lang") || "").trim().toLowerCase();
  if (lang === "en" || lang.startsWith("en-")) return true;
  const flag = String(params.get("englishOnly") || "").trim().toLowerCase();
  return flag === "1" || flag === "true";
}
