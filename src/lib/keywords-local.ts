// ── Local search-keyword extractor (ZERO LLM, ZERO network) ───────────────────
//
// The 'search' image source (real web photos) writes ONE short Google-style
// search query pair (primary + alternate) per narration chunk. This module
// does that 100% LOCALLY and DETERMINISTICALLY — no Z.ai, no LLM, no quota,
// no rate-limit waits. It runs in milliseconds for any script size (a
// 5,000-word script = ~40 chunks = instant).
//
// It mirrors the same quality rules the LLM keyword-writer used:
//   1. CONCRETE PHOTOGRAPHABLE VISUALS ONLY — abstract/emotional concepts
//      (grief, persistence, hope…) are translated into concrete scenes via
//      a curated VISUAL-METAPHOR table (the camera must be able to see it).
//   2. PRIMARY = the chunk's literal concrete subject.
//   3. ALTERNATE = a DIFFERENT concrete visual on the same meaning (another
//      scene/setting/metaphor) — used automatically when the primary query
//      finds nothing usable.
//   4. 3–7 words per query; photo helper words at the end are allowed.
//   5. No AI-prompt words, no abstract words in the final query.
//
// Deterministic beats an LLM here in one more way: the same script always
// produces the same keywords — reproducible runs, zero drift.

export interface LocalKeywordPair {
  primary: string
  alternate: string
}

// ── CHARACTER-NAME EXTRACTION (owner request) ─────────────────────────────────
//
// "Google sy jo images leta ha agent wo script ma jo jo character aye ga
//  character names k hissab sy images ley ga hur hall ma" — when a script
//  names CHARACTERS (Albert Einstein, Napoleon, a city, a brand…), the image
//  search must follow THOSE names, in every scenario.
//
// This is a deterministic proper-noun detector (no LLM):
//   • MID-SENTENCE capitalized words are strong name evidence (sentence-start
//     capitals are just grammar).
//   • A sentence-start capital STILL qualifies when the word appears ≥3 times
//     (recurring subject) or also mid-sentence somewhere.
//   • Consecutive capitals merge into full names ("Albert Einstein").
//     Titles (Mr/Dr/President…) attach to the following capital.
//   • Months/days/languages/nationalities/common acronyms are NOT characters.
// The output powers both the per-chunk keyword pairs and the YouTube B-roll
// search queries (src/lib/video/clips-fetch.ts).

const NON_CHARACTER_CAPS = new Set([
  // months / days
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December', 'Monday', 'Tuesday',
  'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
  // languages / nationalities (grammar, not a searchable character)
  'English', 'German', 'French', 'Spanish', 'Russian', 'Chinese', 'Japanese',
  'Korean', 'Arabic', 'Hindi', 'Urdu', 'Italian', 'Portuguese', 'Dutch',
  'American', 'British', 'European', 'African', 'Asian', 'Indian', 'Pakistani',
  'Germanys', 'Russias',
  // common grammar / glue caps
  'I', 'A', 'An', 'The', 'But', 'And', 'Or', 'So', 'If', 'Then', 'Now',
  'This', 'That', 'These', 'Those', 'There', 'Here', 'What', 'When', 'Where',
  'Why', 'How', 'Who', 'Its', "It's", 'You', 'Your', 'We', 'Our', 'They',
  'Their', 'He', 'She', 'His', 'Her', 'Chapter', 'Part', 'Act', 'Scene',
  'Episode', 'Section', 'Step', 'First', 'Second', 'Third', 'Finally',
  'Meanwhile', 'However', 'Therefore', 'Because', 'Also', 'Plus', 'Okay',
  'Well', 'Anyway', 'Instead', 'Actually', 'Basically', 'Today', 'Tonight',
  'Yesterday', 'Tomorrow', 'Earth', 'Internet', 'Google', 'Youtube',
  // acronyms that flood modern scripts but are not characters
  'AI', 'TV', 'OK', 'US', 'UK', 'EU', 'UN', 'PC', 'PS', 'CD', 'DVD', 'APP',
  'WSJ', 'CEO', 'CTO', 'CFO', 'USA', 'USSR', 'RSS', 'FAQ'
])

const TITLE_WORDS = new Set([
  'Mr', 'Mrs', 'Ms', 'Dr', 'Prof', 'Professor', 'Sir', 'Lady', 'Lord', 'King',
  'Queen', 'President', 'Captain', 'General', 'Saint', 'St', 'Pope', 'Father',
  'Brother', 'Sister', 'Uncle', 'Aunt', 'Detective', 'Agent', 'Doctor'
])

// ── PERSON EVIDENCE (audit fix B2 — the "Hidden Electricity" bug) ──────────
//
// PROBLEM: any recurring capitalized phrase qualified as a "character"
// (midCount≥1 OR totalCount≥3) — so script TOPICS ("Hidden Electricity") and
// places ("United States") were injected into EVERY chunk's query via the
// carry/fallback rules ("main character"), poisoning the whole image search
// (1160/1164 slots failed in the observed run). A real CHARACTER, per the
// owner's intent, is a PERSON the narration follows. Fix: multi-token names
// (and single-token carry candidates) need PERSON EVIDENCE — a title word, a
// given-name token, or a speech-verb co-occurrence ("Einstein explained…").
// Entities WITHOUT evidence still work for chunks that literally mention them
// (topical queries — good); they just never ride along as the carry.

/** Common English given names (top ~300) + famous historical surnames that
 *  scripts narrate about. Lowercase — tokens are compared lowercased. */
const GIVEN_NAMES = new Set([
  // top US/UK first names (both genders)
  'james', 'john', 'robert', 'michael', 'william', 'david', 'richard', 'joseph',
  'thomas', 'charles', 'christopher', 'daniel', 'matthew', 'anthony', 'mark',
  'donald', 'steven', 'paul', 'andrew', 'joshua', 'kenneth', 'kevin', 'brian',
  'george', 'edward', 'ronald', 'timothy', 'jason', 'jeffrey', 'ryan', 'jacob',
  'gary', 'nicholas', 'eric', 'jonathan', 'stephen', 'larry', 'justin', 'scott',
  'brandon', 'benjamin', 'samuel', 'gregory', 'frank', 'alexander', 'raymond',
  'patrick', 'jack', 'dennis', 'jerry', 'tyler', 'aaron', 'jose', 'adam',
  'nathan', 'henry', 'douglas', 'zachary', 'peter', 'kyle', 'walter', 'ethan',
  'jeremy', 'harold', 'keith', 'christian', 'roger', 'noah', 'gerald', 'carl',
  'terry', 'sean', 'austin', 'arthur', 'lawrence', 'jesse', 'dylan', 'bryan',
  'joe', 'jordan', 'billy', 'bruce', 'albert', 'willie', 'gabriel', 'logan',
  'alan', 'juan', 'wayne', 'roy', 'ralph', 'randy', 'eugene', 'vincent',
  'russell', 'elijah', 'louis', 'bobby', 'philip', 'johnny', 'mary', 'patricia',
  'jennifer', 'linda', 'elizabeth', 'barbara', 'susan', 'jessica', 'sarah',
  'karen', 'nancy', 'margaret', 'lisa', 'betty', 'dorothy', 'sandra', 'ashley',
  'kimberly', 'emily', 'donna', 'michelle', 'carol', 'amanda', 'melissa',
  'deborah', 'stephanie', 'rebecca', 'laura', 'sharon', 'cynthia', 'kathleen',
  'amy', 'angela', 'shirley', 'anna', 'brenda', 'pamela', 'nicole', 'emma',
  'samantha', 'katherine', 'christine', 'debra', 'rachel', 'catherine', 'carolyn',
  'janet', 'ruth', 'maria', 'heather', 'diane', 'julie', 'joyce', 'victoria',
  'olivia', 'kelly', 'christina', 'lauren', 'joan', 'evelyn', 'judith', 'andrea',
  'hannah', 'megan', 'cheryl', 'jacqueline', 'martha', 'gloria', 'teresa', 'ann',
  'sara', 'madison', 'frances', 'kathryn', 'janice', 'jean', 'abigail', 'alice',
  'judy', 'sophia', 'grace', 'denise', 'amber', 'marilyn', 'danielle', 'beverly',
  'isabella', 'theresa', 'diana', 'natalie', 'brittany', 'charlotte', 'marie',
  'kayla', 'alexis', 'lori',
  // famous figures scripts commonly narrate (surname-only mentions)
  'napoleon', 'einstein', 'tesla', 'edison', 'franklin', 'churchill', 'lincoln',
  'darwin', 'newton', 'galileo', 'aristotle', 'plato', 'socrates', 'caesar',
  'cleopatra', 'gandhi', 'mandela', 'shakespeare', 'mozart', 'beethoven',
  'daedalus', 'archimedes', 'pythagoras', 'nostradamus', 'machiavelli'
])

/** Speech/action verbs that, within ~8 words after a name, prove a PERSON
 *  (things say/recollect/argue — places and concepts don't). */
const SPEECH_VERB_RE =
  /\b(?:said|says|saying|told|tells|telling|asked|asks|asking|replied|replies|shouted|shouts|whispered|whispers|whispering|explained|explains|explaining|argued|argues|arguing|claimed|claims|claiming|announced|announces|announcing|wrote|writes|writing|remembered|remembers|recalled|recalls|recalling|described|describes|describing|noted|notes|noting|added|adds|adding|concluded|concludes|concluding|believed|believes|believing|insisted|insists|insisting|warned|warns|warning|promised|promises|promising|declared|declares|declaring|muttered|muttering|sighed|sighing|laughed|laughs|laughing|cried|cries|crying|smiled|smiles|smiling|walked|walks|walked|arrived|arrives|arriving|left|leaves|leaving|born|died|lived|lives|living|grew|grows|worked|works|working|studied|studies|studying|invented|invents|inventing|discovered|discovers|discovering|built|builds|building|founded|founds|founding|led|leads|leading|ruled|rules|ruling|won|wins|winning|lost|loses|losing|fought|fights|fighting)\b/i

/** PERSON EVIDENCE for a detected "character" name in THIS script:
 *  • any token is a person TITLE (President Lincoln) → person
 *  • any token is a known given name / famous surname (Albert Einstein,
 *    Napoleon) → person
 *  • the name co-occurs with a speech/person verb within ~60 chars after one
 *    of its mentions ("Einstein explained…") → person
 *  Used by extractKeywordPairs (carry/fallback) and the search ladder's
 *  mainCharacterFallback — a place/topic phrase NEVER rides along as a
 *  character into chunks that never mention it. */
export function isPersonName(name: string, script: string): boolean {
  const tokens = name
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1)
  if (tokens.length === 0) return false
  for (const rawTok of name.split(/\s+/)) {
    if (TITLE_WORDS.has(rawTok.replace(/[^A-Za-z]/g, ''))) return true
  }
  if (tokens.some((t) => GIVEN_NAMES.has(t))) return true
  // Speech-verb co-occurrence: find a mention and look at the next ~60 chars.
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const mention = new RegExp(escaped + '[^.\\n]{0,60}', 'gi')
  let m: RegExpExecArray | null
  while ((m = mention.exec(script)) !== null) {
    if (SPEECH_VERB_RE.test(m[0])) return true
  }
  return false
}

interface CapToken {
  raw: string
  lower: string
  /** capitalized AND NOT at a sentence start (strong evidence). */
  midSentence: boolean
}

/** Detect recurring proper nouns ("characters") in a script, ranked by
 *  strength. Returns display-cased names, strongest first (max 8). */
export function extractCharacterNames(script: string): string[] {
  const rawTokens = script.replace(/\s+/g, ' ').trim().split(' ')
  if (rawTokens.length === 0) return []

  const stripWord = (t: string): string =>
    t.replace(/^[^A-Za-z]+|[^A-Za-z']+$/g, '').replace(/'s$/i, '')
  const isCapitalized = (w: string): boolean => /^[A-Z][a-z'\-]+$/.test(w)
  const isAcronym = (w: string): boolean => /^[A-Z]{2,4}$/.test(w)

  let sentenceStart = true
  const capRuns: CapToken[][] = []
  let currentRun: CapToken[] = []

  const flushRun = (): void => {
    if (currentRun.length > 0) capRuns.push(currentRun)
    currentRun = []
  }

  for (const raw of rawTokens) {
    const stripped = stripWord(raw)
    if (!stripped) {
      // punctuation-only token (… — .) — keep going, could end a sentence
      if (/[.!?]$/.test(raw)) sentenceStart = true
      continue
    }
    const endsSentence = /[.!?…]+$/.test(raw)
    const cap = isCapitalized(stripped) || isAcronym(stripped)
    const isTitle = TITLE_WORDS.has(stripped)
    const filtered = NON_CHARACTER_CAPS.has(stripped) && !isTitle

    if (cap && !filtered) {
      currentRun.push({
        raw: isTitle ? stripped : stripped,
        lower: stripped.toLowerCase(),
        midSentence: !sentenceStart || isTitle
      })
      // A comma / semicolon / colon separates entities — "in Berlin, Kaiser
      // Wilhelm ruled" must NOT merge Berlin+Kaiser into one name. A sentence
      // END (. ! ?) separates even harder — "…in Princeton. Napoleon once…"
      // must never become "Princeton Napoleon".
      if (/[,;:]+$/.test(raw) || endsSentence) flushRun()
    } else {
      // A lowercase/filtered word breaks a name run — EXCEPT a title that was
      // filtered as standalone still binds forward when next is capital? No:
      // filtered titles only bind when the title ITSELF survives the caps test
      // (they do: "Dr" is capitalized and in TITLE_WORDS).
      flushRun()
    }
    sentenceStart = endsSentence
  }
  flushRun()

  // Collapse each run into candidate names (1..3 tokens).
  interface Candidate {
    name: string
    lower: string
    midCount: number
    totalCount: number
    multiToken: boolean
  }
  const candidates = new Map<string, Candidate>()
  const bump = (name: string, mid: boolean): void => {
    const lower = name.toLowerCase()
    const c = candidates.get(lower) ?? {
      name,
      lower,
      midCount: 0,
      totalCount: 0,
      multiToken: name.includes(' ')
    }
    if (mid) c.midCount++
    c.totalCount++
    candidates.set(lower, c)
  }

  for (const run of capRuns) {
    // Titles lean forward: "President Lincoln" → keep the title inside the name
    // only when followed by a capital (they are, by run construction).
    // Emit the FULL run (≤3 tokens) plus, for 3-token runs, the last 2 tokens
    // (often the personal name: "Dr. Albert Einstein" → "Albert Einstein").
    const tokens = run.map((t) => t.raw)
    if (tokens.length <= 3) {
      bump(tokens.join(' '), run.some((t) => t.midSentence))
    } else {
      // Long run (likely a place/organization chain) — take 2-word windows.
      for (let i = 0; i + 1 < tokens.length; i += 2) {
        bump(`${tokens[i]} ${tokens[i + 1]}`, run[i].midSentence || run[i + 1].midSentence)
      }
    }
    if (tokens.length >= 2) {
      const tail = tokens.filter((t) => !TITLE_WORDS.has(t))
      if (tail.length >= 1 && tail.length <= 2) {
        bump(tail.join(' '), run.some((t) => t.midSentence))
      }
    }
    // Every single token also counts (single-word characters: "Napoleon").
    for (const t of run) {
      if (!TITLE_WORDS.has(t.raw)) bump(t.raw, t.midSentence)
    }
  }

  // Qualification: mid-sentence evidence ≥1, OR total ≥3 (recurring subject).
  // Score: mid-sentence evidence weighs double; multi-token names get a bonus.
  // The dedupe below prefers FULL multi-token names over their single tokens
  // ("Albert Einstein" beats both "Albert" and "Einstein" — the full name is
  // the strongest image-search query).
  const qualified = [...candidates.values()]
    .filter((c) => c.name.length > 2 && (c.midCount >= 1 || c.totalCount >= 3))
    .map((c) => ({ ...c, score: c.midCount * 2 + c.totalCount }))
    .sort((a, b) => (a.multiToken === b.multiToken ? b.score - a.score : a.multiToken ? -1 : 1))

  // Prefer the richest form: if "albert einstein" and "einstein" both
  // qualified, keep the longer name (dedupe by token-overlap).
  const kept: Candidate[] = []
  for (const c of qualified) {
    const clashing = kept.some((k) => {
      const kt = k.lower.split(' ')
      const ct = c.lower.split(' ')
      return kt.some((t) => ct.includes(t))
    })
    if (!clashing) kept.push(c)
    if (kept.length >= 8) break
  }
  return kept.map((k) => k.name)
}

/** Which of the detected characters are mentioned in this chunk? (All tokens
 *  of the name — order-insensitive, case-insensitive. A SURNAME-only mention
 *  ("Einstein") also matches its full name ("Albert Einstein") — ranked after
 *  full mentions so the specific form wins when both appear.) */
export function charactersInChunk(chunkText: string, characters: string[]): string[] {
  const lower = ` ${chunkText
    .toLowerCase()
    .replace(/['’]s\b/g, ' ')
    .replace(/[^a-z0-9'\s]/g, ' ')
    .replace(/\s+/g, ' ')} `
  const full: string[] = []
  const bySurname: string[] = []
  for (const name of characters) {
    const toks = name.toLowerCase().split(/\s+/).filter((t) => t.length > 1)
    if (toks.length === 0) continue
    if (toks.every((t) => lower.includes(` ${t} `))) {
      full.push(name)
    } else if (toks.length > 1 && lower.includes(` ${toks[toks.length - 1]} `)) {
      bySurname.push(name)
    }
  }
  return [...full, ...bySurname]
}

/** Extract one (primary, alternate) query pair from a narration chunk.
 *  When `characters` are known and one is mentioned in this chunk, the
 *  CHARACTER query becomes the primary — in EVERY scenario (owner request:
 *  images follow character names, always). OWNER RULE "just onhi ki images":
 *  when the script has characters but THIS chunk names none, the query still
 *  follows a character — `fallbackCharacter` (the nearest mentioned character
 *  in the narration, else the script's main character) — so EVERY image in
 *  the video is of the script's characters, never generic stock photos. */
export function extractKeywordPair(
  chunkText: string,
  characters: string[] = [],
  fallbackCharacter?: string
): LocalKeywordPair {
  const raw = chunkText.replace(/\s+/g, ' ').trim()
  const words = raw
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, ' ')
    .split(/\s+/)
    .filter(Boolean)

  const content = words.filter(
    (w) => !STOPWORDS.has(w) && w.length > 2 && !/^\d+$/.test(w)
  )

  // ── 1. Abstract-concept detection → visual-metaphor translation ─────────
  // Any abstract word found in the chunk contributes its TWO concrete
  // scenes. The abstract words themselves are REMOVED from the literal
  // composition — searching "grief"/"persistence" returns posters and ads,
  // not usable photos.
  const abstractScenes: string[] = []
  const abstractWords = new Set<string>()
  for (const w of content) {
    const hit = ABSTRACT_SCENES.get(w) ?? ABSTRACT_SCENES.get(singularize(w))
    if (hit) {
      abstractWords.add(w)
      if (!abstractScenes.includes(hit[0])) abstractScenes.push(hit[0])
      if (!abstractScenes.includes(hit[1])) abstractScenes.push(hit[1])
    }
  }

  // Literal pool = concrete words only (no abstract, no pure numbers).
  const literal = content.filter((w) => !abstractWords.has(w))

  // ── 0. CHARACTER-NAME PRIORITY (owner request — "hur hall ma") ──────────
  // If a detected character is mentioned in this chunk, its query leads.
  // A chunk that names NO character still follows one — the carry character
  // (nearest mention in the narration, else the script's main) — per the
  // owner rule that only the script's characters' images are used.
  const charsHere = charactersInChunk(raw, characters)
  // Person-first ranking: multi-token names (people — "Albert Einstein")
  // beat single-token places ("Bern") for the lead query.
  const rankedHere = [...charsHere].sort(
    (a, b) => b.split(/\s+/).length - a.split(/\s+/).length
  )
  const fallbackName = fallbackCharacter?.trim() ?? ''
  // A lone place name loses to the narration's current PERSON (carry) — the
  // owner's rule is about the script's characters, and people carry the story.
  const placeOnly = rankedHere.length === 1 && !rankedHere[0].includes(' ')
  let leadChars: string[]
  if (rankedHere.length === 0) {
    leadChars = fallbackName.length >= 3 ? [fallbackName] : []
  } else if (placeOnly && fallbackName.includes(' ')) {
    leadChars = [fallbackName]
  } else {
    leadChars = rankedHere
  }
  const nameTokens = new Set(leadChars.flatMap((n) => n.toLowerCase().split(/\s+/)))
  // Context words: the chunk's own salient content that is NOT part of the
  // name — grounds the photo in the scene ("albert einstein lecture hall").
  const ctxWords = literal.filter((w) => !nameTokens.has(w)).slice(0, 4)
  if (leadChars.length > 0) {
    const main = leadChars[0]
    const mainTokens = main.toLowerCase().split(/\s+/).length
    const ctxBudget = mainTokens >= 2 ? 1 : 2
    // STRONG context only: imagery nouns or long meaningful words. Weak
    // glue verbs ("worked", "spent", "later") drag in scene/object photos —
    // a name-only query gets "portrait" appended instead so the engine ranks
    // FACE photos of the character (owner rule: the image shows the person).
    const strongCtx = ctxWords.filter((w) => IMAGERY_WORDS.has(w) || w.length >= 7)
    const ctxPick = (from: number, to: number): string =>
      strongCtx.slice(from, to).join(' ').trim()
    const primaryCtx = ctxPick(0, ctxBudget)
    const primary = primaryCtx
      ? clipWords(`${main} ${primaryCtx}`, 5)
      : `${clipWords(main, 4)} portrait`
    let alternate: string
    if (leadChars.length > 1) {
      const second = leadChars[1]
      const secondTokens = second.toLowerCase().split(/\s+/).length
      const altCtx = ctxPick(secondTokens >= 2 ? 0 : 1, secondTokens >= 2 ? 1 : 3)
      alternate = altCtx
        ? clipWords(`${second} ${altCtx}`, 5)
        : `${clipWords(second, 4)} portrait`
    } else {
      const altCtx = ctxPick(1, 3)
      alternate = altCtx
        ? clipWords(`${main} ${altCtx}`, 5)
        : `${clipWords(main, 3)} portrait`
    }
    if (normalizeQuery(alternate) === normalizeQuery(primary)) {
      alternate = `${clipWords(main, 3)} portrait`
    }
    return { primary, alternate }
  }

  // ── 2. Salience ranking of the literal words ─────────────────────────────
  const scored = literal.map((w, i) => {
    let s = 1
    if (IMAGERY_WORDS.has(w)) s += 2.5 // inherently photographable
    s += Math.max(0, 8 - i) * 0.25 // earlier in the chunk = more salient
    s += Math.min(w.length, 11) * 0.08 // longer content words carry meaning
    return { w, s }
  })
  const top = [...scored].sort((a, b) => b.s - a.s).slice(0, 6).map((x) => x.w)

  // How visual is this chunk literally? (fraction of top words a camera
  // could photograph) — decides metaphor vs literal primary.
  const imageryDensity =
    top.length > 0 ? top.filter((w) => IMAGERY_WORDS.has(w)).length / top.length : 0
  const useMetaphor =
    abstractScenes.length > 0 && (literal.length < 3 || imageryDensity < 0.5)

  // ── 3. Compose the PRIMARY query ─────────────────────────────────────────
  let primary: string
  if (useMetaphor) {
    // The chunk is abstract/emotional — its best VISUAL TRANSLATION is the
    // primary query (a concrete scene that evokes the meaning).
    primary = abstractScenes[0]
  } else {
    const ordered = orderPreserving(top, literal).slice(0, 5)
    primary = ordered.length >= 2 ? ordered.join(' ') : literal.slice(0, 4).join(' ')
    if (primary.trim().length < 4) {
      primary = abstractScenes[0] ?? raw.slice(0, 40)
    }
  }
  primary = clipWords(primary, 6)

  // ── 4. Compose the ALTERNATE query (a DIFFERENT visual, same meaning) ─────
  let alternate: string
  if (useMetaphor) {
    alternate =
      abstractScenes[1] ?? `${clipWords(primary, 4)} wide shot`
  } else if (abstractScenes.length > 0) {
    // literal primary → the metaphor scene is a natural DIFFERENT alternate
    alternate = abstractScenes[0]
  } else {
    const rest = [...scored]
      .sort((a, b) => b.s - a.s)
      .slice(1, 6)
      .map((x) => x.w)
    const ordered = orderPreserving(rest, literal).slice(0, 4)
    alternate = ordered.length >= 2 ? ordered.join(' ') : `${clipWords(primary, 4)} wide shot`
  }
  alternate = clipWords(alternate, 6)
  if (normalizeQuery(alternate) === normalizeQuery(primary)) {
    alternate = `${clipWords(primary, 4)} wide shot`
  }

  return { primary, alternate }
}

/** Keyword pairs for every chunk — instant, no AI calls.
 *  `script` (optional, defaults to the joined chunks) drives character-name
 *  detection so queries follow the script's characters. Chunks that name no
 *  character CARRY the nearest mentioned one (backward, then forward; else
 *  the script's main character) — the owner rule "just onhi ki images use hon
 *  gy": when the script has characters, every image is of those characters.
 *
 *  AUDIT fix (B2 — the "Hidden Electricity" bug): the carry/fallback rule is
 *  now PERSON-ONLY, and the returned `characters` list is ordered
 *  PERSONS-FIRST — so the search ladder's `characters[0]` (mainCharacter) is
 *  a real person whenever one exists, never a topic phrase like "Hidden
 *  Electricity" or a place like "United States". Non-person entities still
 *  lead the queries of chunks that LITERALLY mention them (topical,
 *  correct) — they just never carry into unrelated chunks. */
export function extractKeywordPairs(
  chunks: { text: string }[],
  script?: string
): { primaries: string[]; alternates: string[]; characters: string[] } {
  const source = script && script.trim().length >= 40 ? script : chunks.map((c) => c.text ?? '').join(' ')
  const detected = extractCharacterNames(source)
  // Person evidence on the FULL script — a name needs a title, a given-name
  // token, or a speech-verb co-occurrence to be carryable as a character.
  const personSet = new Set(detected.filter((c) => isPersonName(c, source)))
  // PERSONS FIRST (strongest first within each group) — characters[0] is the
  // main PERSON whenever the script has one.
  const characters = [
    ...detected.filter((c) => personSet.has(c)),
    ...detected.filter((c) => !personSet.has(c))
  ]
  const mentions = chunks.map((c) => charactersInChunk(c.text ?? '', characters))
  const mainCharacter = characters.find((c) => personSet.has(c))
  /** The PERSON this chunk's image should show when the chunk names no
   *  person: the nearest PREVIOUS person mention (the narration's current
   *  subject), then the nearest FORWARD one, else the script's main person.
   *  Place/topic entities never carry (audit fix) — a chunk naming only a
   *  PLACE keeps its own place mention. */
  const personAt = (j: number): string | undefined =>
    mentions[j].find((m) => personSet.has(m))
  const carryFor = (i: number): string | undefined => {
    if (personSet.size === 0) return undefined
    if (personAt(i)) return undefined
    for (let j = i - 1; j >= 0; j--) if (personAt(j)) return personAt(j)
    for (let j = i + 1; j < chunks.length; j++) if (personAt(j)) return personAt(j)
    if (mentions[i].length === 0) return mainCharacter
    return undefined // place-only script chunk — keep its own place mention
  }
  const pairs = chunks.map((c, i) =>
    extractKeywordPair(c.text ?? '', characters, carryFor(i))
  )
  return {
    primaries: pairs.map((p) => p.primary),
    alternates: pairs.map((p) => p.alternate),
    characters
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** Naive singularize (enough for table lookups: dreams→dream, losses→loss). */
function singularize(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`
  if (w.length > 3 && w.endsWith('es') && !w.endsWith('ses')) return w.slice(0, -2)
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1)
  return w
}

/** Keep `words` in the order they appear in `source` (salience picks, order
 * should follow the narration for a natural query). */
function orderPreserving(words: string[], source: string[]): string[] {
  const set = new Set(words)
  return source.filter((w) => set.has(w))
}

function clipWords(q: string, max: number): string {
  const parts = q.split(/\s+/).filter(Boolean).slice(0, max)
  return parts.join(' ')
}

function normalizeQuery(q: string): string {
  return q.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim()
}

// ── Stopword list (filler + glue words that never help image search) ────────
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'is',
  'are', 'was', 'were', 'it', 'this', 'that', 'these', 'those', 'his', 'her',
  'they', 'them', 'we', 'you', 'your', 'our', 'their', 'he', 'she', 'as',
  'for', 'with', 'by', 'from', 'up', 'out', 'so', 'if', 'then', 'than', 'be',
  'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would',
  'can', 'could', 'just', 'about', 'into', 'over', 'after', 'before', 'every',
  'there', 'what', 'when', 'where', 'which', 'who', 'whom', 'why', 'how',
  'not', 'no', 'yes', 'all', 'any', 'some', 'such', 'own', 'same', 'too',
  'very', 's', 't', 'don', 'now', 'also', 'its', 'it\'s', 'one', 'two',
  'get', 'got', 'let', 'like', 'make', 'made', 'much', 'many', 'more',
  'most', 'other', 'others', 'even', 'ever', 'never', 'always', 'still',
  'again', 'back', 'away', 'down', 'off', 'only', 'because', 'while',
  'until', 'since', 'though', 'although', 'however', 'therefore', 'thus',
  'meanwhile', 'instead', 'perhaps', 'somehow', 'anyway', 'moreover',
  'shall', 'should', 'may', 'might', 'must', 'need', 'needs', 'want', 'wants',
  'says', 'said', 'say', 'tell', 'told', 'know', 'known', 'think', 'thought',
  'see', 'seen', 'come', 'came', 'goes', 'gone', 'went', 'take', 'took',
  'gives', 'given', 'give', 'day', 'days', 'time', 'times', 'life', 'lives',
  'people', 'person', 'way', 'ways', 'thing', 'things', 'something',
  'anything', 'nothing', 'everything', 'someone', 'anyone', 'everyone',
  'world', 'years', 'year', 'really', 'actually', 'kind', 'sort', 'keep',
  'kept', 'start', 'started', 'stop', 'stopped', 'look', 'looks', 'looked',
  'feel', 'feels', 'felt', 'find', 'finds', 'found', 'begin', 'began',
  'end', 'ends', 'ended', 'part', 'parts', 'whole', 'each', 'both', 'few',
  'little', 'less', 'least', 'enough', 'almost', 'quite', 'rather'
])

// ── Abstract-concept → concrete photographic scene table ────────────────────
// PRIMARY scene first, ALTERNATE scene second. All scenes are things a camera
// can photograph: people in settings, objects, places, weather, light.
// (Searching the abstract word itself returns posters/ads/stock clutter.)
const ABSTRACT_SCENES = new Map<string, [string, string]>([
  // sorrow family
  ['grief', ['person alone rain window dim room', 'empty chair faded photograph']],
  ['grieving', ['person alone rain window dim room', 'empty chair faded photograph']],
  ['mourning', ['person alone rain window dim room', 'single white flower dark table']],
  ['griefstricken', ['person alone rain window dim room', 'empty chair faded photograph']],
  ['sorrow', ['person sitting alone dark room', 'rain drops sliding window glass']],
  ['sadness', ['person sitting alone dark room', 'rain drops sliding window glass']],
  ['sad', ['person sitting alone gray room', 'rain drops window overcast light']],
  ['heartbroken', ['person alone rain window night', 'wilted flower on empty table']],
  ['heartbreak', ['person alone rain window night', 'wilted flower on empty table']],
  ['loss', ['empty chair by rainy window', 'old photographs scattered dim table']],
  ['losses', ['empty chair by rainy window', 'old photographs scattered dim table']],
  ['pain', ['person holding head dim room', 'cracked earth dry desert close up']],
  ['hurt', ['person holding head dim room', 'storm clouds gathering horizon']],
  ['suffering', ['person huddled dim corner room', 'withered plant dry soil']],
  ['misery', ['person huddled dim corner room', 'storm clouds gathering horizon']],
  ['loneliness', ['solitary figure empty street dusk', 'single lamp post foggy night']],
  ['lonely', ['solitary figure empty street dusk', 'single lamp post foggy night']],
  ['alone', ['solitary figure walking quiet road', 'lone tree standing open field']],
  ['isolation', ['single house surrounded fog', 'lone boat calm misty lake']],
  ['despair', ['person head in hands dark room', 'long shadow empty corridor end']],
  ['hopeless', ['person head in hands dark room', 'long shadow empty corridor end']],
  ['emptiness', ['empty room bare white walls', 'long straight empty road horizon']],
  ['empty', ['empty room bare white walls', 'long straight empty road horizon']],

  // struggle / perseverance family
  ['struggle', ['climber gripping steep rock face', 'person pushing heavy load uphill']],
  ['struggling', ['climber gripping steep rock face', 'person pushing heavy load uphill']],
  ['hardship', ['worker rest field sunset', 'hands calloused working close up']],
  ['sacrifice', ['candles burning dark altar', 'soldier boots standing rain']],
  ['persistence', ['climber ascending steep mountain cliff', 'runner training rain dark road']],
  ['persistent', ['climber ascending steep mountain cliff', 'runner training rain dark road']],
  ['perseverance', ['climber ascending steep mountain cliff', 'runner training rain dark road']],
  ['endurance', ['marathon runner late night road', 'swimmer open water dawn']],
  ['grit', ['boxer wrapped hands training gym', 'hands gripping rough rope close up']],
  ['determination', ['close up focused eyes dawn light', 'athlete tense starting line blocks']],
  ['determined', ['close up focused eyes dawn light', 'athlete tense starting line blocks']],
  ['resilience', ['tree bending storm strong wind', 'green sprout growing cracked concrete']],
  ['resilient', ['tree bending storm strong wind', 'green sprout growing cracked concrete']],
  ['discipline', ['athlete training dawn empty gym', 'neatly made bed morning light room']],
  ['consistency', ['runner same route every morning', 'stacked stones balanced tower water']],
  ['patience', ['fisherman waiting calm water dawn', 'hourglass sand slowly falling desk']],
  ['effort', ['athlete straining training close up', 'hands gripping rope climbing wall']],
  ['exhaustion', ['runner collapsed track sunset', 'worker resting against wall dusk']],
  ['fatigue', ['runner collapsed track sunset', 'tired hands rubbing face dim light']],
  ['failure', ['fallen runner on track rain', 'cracked mirror dim room reflection']],
  ['failed', ['fallen runner on track rain', 'cracked mirror dim room reflection']],
  ['setback', ['runner fallen getting up track', 'waves crashing rock shoreline storm']],
  ['defeat', ['boxer sitting corner ring after fight', 'head bowed locker room dim light']],
  ['rejection', ['closed door dark hallway', 'letter crumpled on desk lamp light']],
  ['obstacle', ['wall blocking path canyon', 'boulders fallen narrow mountain trail']],
  ['obstacles', ['wall blocking path canyon', 'boulders fallen narrow mountain trail']],

  // hope / positive family
  ['hope', ['sun rays breaking storm clouds', 'green sprout growing cracked concrete']],
  ['hopeful', ['sun rays breaking storm clouds', 'person walking toward sunrise light']],
  ['faith', ['prayer beads resting old hands', 'cathedral light beams through dust']],
  ['belief', ['prayer beads resting old hands', 'light beam through dark forest mist']],
  ['believe', ['person standing mountain top sunrise', 'light beam through dark forest mist']],
  ['optimism', ['person walking toward sunrise horizon', 'flowers blooming spring meadow']],
  ['courage', ['person standing cliff edge strong wind', ' firefighter walking toward smoke']],
  ['brave', ['person standing cliff edge strong wind', 'climber first step steep wall']],
  ['bravery', ['person standing cliff edge strong wind', 'soldier marching morning fog']],
  ['strength', ['blacksmith hammering glowing steel', 'old weathered hands gripping stone']],
  ['strong', ['blacksmith hammering glowing steel', 'tree roots gripping cliff rock']],
  ['confidence', ['person standing tall city rooftop dawn', 'straight posture walking sunlit street']],
  ['freedom', ['bird flying open sky sunrise', 'person arms wide cliff ocean wind']],
  ['free', ['bird flying open sky sunrise', 'open road stretching desert horizon']],
  ['liberation', ['chains broken on ground light', 'bird flying open sky sunrise']],
  ['peace', ['calm lake mirror still morning', 'zen stones stacked water surface']],
  ['calm', ['calm lake mirror still morning', 'zen stones stacked water surface']],
  ['stillness', ['fog resting quiet forest morning', 'candle flame steady dark room']],
  ['silence', ['fog resting quiet forest morning', 'snow falling empty street night']],
  ['quiet', ['empty library aisle morning light', 'snow falling quiet street night']],
  ['serenity', ['calm lake mirror still morning', 'lotus flower floating pond water']],
  ['clarity', ['crystal clear water surface close up', 'blue sky single cloud horizon']],
  ['focus', ['camera lens sharp focus close up', 'chess player thinking board close up']],
  ['purpose', ['compass needle pointing north close up', 'lighthouse beam cutting night fog']],
  ['meaning', ['compass needle pointing north close up', 'old books open candle light']],
  ['destiny', ['path forking mountain valley sunset', 'stars wheeling night sky long exposure']],
  ['dream', ['person sleeping moonlight window', 'child reaching for stars night sky']],
  ['dreams', ['person sleeping moonlight window', 'child reaching for stars night sky']],
  ['ambition', ['young person gazing city skyline night', 'mountain summit distant sunrise']],
  ['passion', ['flames burning dark close up', 'dancer mid leap dramatic stage light']],
  ['desire', ['person gazing horizon golden light', 'hand reaching toward light beam']],
  ['motivation', ['runner lacing shoes before dawn', 'alarm clock sunrise window morning']],
  ['inspiration', ['light beam breaking dark clouds', 'painter brush first stroke canvas']],
  ['motivated', ['runner lacing shoes before dawn', 'person stretching sunrise rooftop']],
  ['enthusiasm', ['crowd cheering concert lights', 'kids running field golden hour']],

  // growth / change family
  ['growth', ['green sprout growing cracked concrete', 'tree sapling sunlight forest floor']],
  ['growing', ['green sprout growing cracked concrete', 'vine climbing brick wall sunlight']],
  ['progress', ['climber ascending mountain switchbacks', 'stairs ascending toward light']],
  ['journey', ['lone traveler walking mountain path sunrise', 'train tracks curving into mist']],
  ['path', ['forest path sunlight through trees', 'footprints on quiet beach sand']],
  ['road', ['open road curving mountain valley', 'desert highway long straight horizon']],
  ['transformation', ['butterfly emerging chrysalis close up', 'caterpillar on leaf morning light']],
  ['change', ['seasons changing same tree four seasons', 'river carving canyon rock layers']],
  ['rebirth', ['green shoots after forest fire', 'sun rising over dark horizon sea']],
  ['renewal', ['rain washing over green leaves', 'spring flowers blooming snow melt']],
  ['healing', ['hands holding small plant soil', 'light bandaging gentle morning light']],
  ['beginning', ['sunrise first light horizon sea', 'first page open notebook coffee']],
  ['start', ['runner starting blocks morning track', 'match striking first flame dark']],
  ['ending', ['sun setting over calm ocean', 'book closing on table lamp light']],
  ['finish', ['runner crossing finish line arms up', 'tape breaking across finish line']],
  ['completion', ['final stone placed on wall', 'architect unrolling finished blueprint']],

  // success family
  ['success', ['person arms raised mountain summit sunrise', 'trophy held high stadium lights']],
  ['succeed', ['person arms raised mountain summit sunrise', 'runner crossing finish line']],
  ['achievement', ['medal hanging close up soft light', 'mountain summit flag planted']],
  ['victory', ['runner arms raised crossing finish line', 'champion trophy held high confetti']],
  ['triumph', ['climber standing on summit sunrise', 'athlete arms wide stadium roar']],
  ['win', ['runner crossing finish line first', 'chess player hand on winning piece']],
  ['winning', ['team celebrating victory stadium', 'trophy lifted into confetti rain']],
  ['celebration', ['confetti falling crowd celebration night', 'fireworks over city skyline']],
  ['accomplishment', ['framed certificate hung on wall', 'bridge completed golden hour']],

  // mindset family
  ['mindset', ['person meditating calm morning light', 'brain model on desk dark library']],
  ['attitude', ['person chin up walking rain', 'straight-backed chair morning room light']],
  ['mindfulness', ['person meditating calm lake dawn', 'tea ceremony slow pour close up']],
  ['meditation', ['person meditating calm lake dawn', 'incense smoke curling quiet room']],
  ['wisdom', ['old hands reading ancient book', 'owl perched twilight forest']],
  ['knowledge', ['library shelves tall books light', 'student notes lamp night desk']],
  ['learning', ['student notes lamp night desk', 'open book pages turning close up']],
  ['truth', ['light beam illuminating dark room', 'clear mountain spring water close up']],
  ['honesty', ['hand on heart close up portrait', 'clear still water reflecting sky']],
  ['integrity', ['straight steel beam structure against sky', 'rock standing firm ocean waves']],
  ['loyalty', ['dog waiting at window for owner', 'soldier standing guard rain night']],
  ['trust', ['hands clasped together close up', 'rope bridge over canyon morning light']],
  ['betrayal', ['knife on dark table single light', 'broken chain link on ground']],
  ['forgiveness', ['hands releasing bird into sky', 'two hands shaking soft light']],
  ['anger', ['storm clouds boiling horizon', 'fists clenched close up dark light']],
  ['rage', ['storm clouds boiling horizon', 'ocean waves crashing rocks fury']],
  ['guilt', ['person head bowed dim light corner', 'shadow long across empty floor']],
  ['shame', ['person hiding face in hands', 'curtain half drawn dark room']],
  ['pride', ['person standing tall sunset ridge', 'lion standing on rock golden light']],
  ['envy', ['person watching others through window', 'wilted flower next to blooming one']],
  ['jealousy', ['person watching others through window', 'storm cloud edge stealing sunlight']],
  ['gratitude', ['hands cupped receiving morning light', 'family warm dinner table candle light']],
  ['kindness', ['hands giving food to homeless person', 'person helping elderly cross street']],
  ['compassion', ['hands holding cold small bird', 'nurse holding patient hand close up']],
  ['empathy', ['two people sitting head to head talking', 'hands reaching across table']],
  ['love', ['couple silhouette sunset ocean', 'two hands interlaced golden hour close up']],
  ['loved', ['family embrace warm kitchen light', 'grandmother grandchild hug porch light']],

  // time / reflection family
  ['time', ['hourglass sand falling dark desk', 'clock face close up dramatic light']],
  ['memory', ['old photographs scattered wooden table', 'childhood toy on dusty shelf']],
  ['memories', ['old photographs scattered wooden table', 'faded letters tied with string']],
  ['nostalgia', ['vinyl record spinning warm lamp light', 'old train station empty morning']],
  ['regret', ['person looking back on long road', 'unsent letter on dim desk']],
  ['reflection', ['person reflected in rain puddle night', 'mirror calm lake mountains morning']],
  ['introspection', ['person journaling by lamp night', 'single figure standing still fog']],
  ['patience', ['fisherman waiting calm water dawn', 'hourglass sand slowly falling desk']],
  ['death', ['autumn leaves falling slow motion', 'single candle flame in dark room']],
  ['mortality', ['autumn leaves falling slow motion', 'hourglass nearly empty dark desk']],
  ['legacy', ['old tree with deep roots meadow', 'engraved stone monument sunset']],
  ['sacrifice', ['candles burning dark altar', 'soldier boots standing rain']],

  // social concepts
  ['freedom', ['bird flying open sky sunrise', 'person arms wide cliff ocean wind']],
  ['justice', ['scales of justice close up marble', 'courthouse columns morning light']],
  ['equality', ['identical stones stacked balanced tower', 'people standing same level line sunrise']],
  ['community', ['neighbors gathered street dinner table', 'team hands stacked together close up']],
  ['teamwork', ['team hands stacked together close up', 'rowers pulling oars in sync dawn']],
  ['leadership', ['person walking ahead group summit trail', 'captain at ship wheel dawn']],
  ['family', ['family dinner table warm candle light', 'silhouette parents child sunset field']],
  ['friendship', ['two friends walking sunset beach', 'group laughing around campfire night']],
  ['connection', ['hands reaching toward each other light', 'bridge connecting two cliffs fog']],
  ['communication', ['two people deep conversation cafe', 'phone screen glowing dark room face']],
  ['conflict', ['two storm fronts colliding sky', 'chess pieces mid confrontation board']],
  ['war', ['empty battlefield dusk smoke', 'soldier silhouette trench rain']],
  ['chaos', ['storm ocean waves crashing aerial', 'city crowd rushing motion blur']],
  ['order', ['perfectly arranged tools on workshop wall', 'geometric city grid aerial morning']],
  ['system', ['gears turning machine close up', 'circuit board macro blue light']],
  ['technology', ['circuit board macro blue light', 'data center rows server lights']],
  ['future', ['city skyline glass towers sunset', 'rocket launching night sky trail']],
  ['past', ['ruins overgrown with vines morning', 'sepia old street horse carriage']],
  ['history', ['ancient stone ruins golden hour', 'museum artifacts lit display dark']],
  ['society', ['busy city crowd crossing street aerial', 'skyscraper windows grid sunset']],
  ['poverty', ['worn hands counting coins close up', 'small modest room single light']],
  ['wealth', ['gold coins stacked dramatic light', 'luxury watch macro black glass']],
  ['poor', ['worn hands counting coins close up', 'bare feet on cracked earth road']],
  ['rich', ['gold coins stacked dramatic light', 'penthouse view city night lights']]
])

// ── Inherently visual words (photographable subjects/settings/light) ────────
// Their presence boosts a word's salience — they make good image queries.
const IMAGERY_WORDS = new Set([
  'mountain', 'mountains', 'ocean', 'sea', 'river', 'lake', 'forest', 'tree',
  'trees', 'rain', 'snow', 'storm', 'cloud', 'clouds', 'sun', 'sunrise',
  'sunset', 'sky', 'star', 'stars', 'moon', 'fire', 'flame', 'smoke', 'fog',
  'mist', 'wind', 'light', 'shadow', 'silhouette', 'dawn', 'dusk', 'night',
  'morning', 'city', 'street', 'road', 'path', 'desert', 'beach', 'cliff',
  'valley', 'field', 'meadow', 'grass', 'flower', 'flowers', 'leaf', 'leaves',
  'hands', 'face', 'eyes', 'feet', 'shoulders', 'child', 'children', 'man',
  'woman', 'girl', 'boy', 'crowd', 'people', 'runner', 'climber', 'athlete',
  'book', 'books', 'letter', 'letters', 'desk', 'lamp', 'window', 'door',
  'chair', 'table', 'candle', 'mirror', 'clock', 'hourglass', 'compass',
  'bridge', 'boat', 'ship', 'train', 'tracks', 'car', 'airplane', 'rocket',
  'building', 'buildings', 'tower', 'tower', 'cathedral', 'temple', 'library',
  'kitchen', 'room', 'streetlight', 'horizon', 'waves', 'tide', 'shore',
  'sand', 'rock', 'rocks', 'boulder', 'stone', 'stones', 'ice', 'glacier',
  'volcano', 'canyon', 'cave', 'waterfall', 'stream', 'creek', 'pond',
  'garden', 'farm', 'barn', 'fence', 'gate', 'stairs', 'steps', 'balcony',
  'rooftop', 'skyline', 'village', 'town', 'market', 'shop', 'factory',
  'machines', 'engine', 'gears', 'wires', 'circuits', 'screens', 'keyboard',
  'pen', 'notebook', 'journal', 'map', 'globe', 'flag', 'banner', 'trophy',
  'medal', 'ribbon', 'rope', 'chain', 'lock', 'key', 'knife', 'hammer',
  'anvil', 'forge', 'drums', 'guitar', 'piano', 'stage', 'spotlight',
  'cinema', 'theater', 'canvas', 'paint', 'brush', 'clay', 'pot', 'bread',
  'coffee', 'tea', 'wine', 'glass', 'bottle', 'candlelight', 'sunlight',
  'moonlight', 'starlight', 'rainbow', 'lightning', 'thunder', 'hail',
  'autumn', 'winter', 'spring', 'summer', 'seasons', 'harvest', 'blossom',
  'petals', 'thorns', 'roots', 'branches', 'canopy', 'trunk', 'bark',
  'creature', 'animal', 'animals', 'bird', 'birds', 'eagle', 'hawk', 'owl',
  'wolf', 'lion', 'deer', 'horse', 'dog', 'cat', 'fish', 'whale', 'dolphin',
  'shark', 'bear', 'fox', 'rabbit', 'snake', 'eagle', 'butterfly', 'bee',
  'spider', 'web', 'shell', 'coral', 'reef', 'island', 'islands', 'coast',
  'harbor', 'port', 'lighthouse', 'dock', 'pier', 'ferry', 'canoe', 'kayak',
  'surf', 'surfer', 'swimmer', 'diver', 'cyclist', 'motorcycle', 'journey',
  'traveler', 'backpack', 'tent', 'campfire', 'wilderness', 'jungle',
  'bamboo', 'rice', 'paddy', 'wheat', 'grain', 'silo', 'windmill', 'dam',
  'bridge', 'tunnel', 'highway', 'traffic', 'neon', 'billboard', 'graffiti',
  'alley', 'courtyard', 'fountain', 'statue', 'monument', 'ruins', 'castle',
  'palace', 'fort', 'wall', 'tower', 'dome', 'arch', 'pillar', 'column',
  'marble', 'wood', 'timber', 'plank', 'nail', 'screw', 'tool', 'tools',
  'workshop', 'smith', 'artisan', 'craft', 'loom', 'thread', 'fabric',
  'silk', 'wool', 'cotton', 'leather', 'boots', 'helmet', 'shield', 'sword',
  'armor', 'banner', 'crown', 'throne', 'empire', 'kingdom', 'victory'
])
