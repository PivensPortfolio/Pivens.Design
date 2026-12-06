// Liberty Daily — shared players + leaderboards, stored in Upstash Redis (Vercel Marketplace).
// Env: KV_REST_API_URL + KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN).

const MAX_PLAYERS = 4
const TZ = 'America/Los_Angeles'
const K = { players: 'civ:players', stats: 'civ:stats', day: (d) => `civ:day:${d}` }

function creds() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN
  return url && token ? { url: url.replace(/\/$/, ''), token } : null
}

async function redis(cmds) {
  const c = creds()
  const res = await fetch(`${c.url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
  })
  if (!res.ok) throw new Error(`redis ${res.status}`)
  const out = await res.json()
  return out.map((r) => {
    if (r.error) throw new Error(r.error)
    return r.result
  })
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })

export function laDate(offsetDays = 0, now = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(now + offsetDays * 86400000))
}
const isDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)
function dayBefore(d) {
  const t = Date.parse(d + 'T12:00:00Z') - 86400000
  return new Date(t).toISOString().slice(0, 10)
}

const hashToObj = (arr) => {
  const o = {}
  for (let i = 0; arr && i < arr.length; i += 2) o[arr[i]] = arr[i + 1]
  return o
}
const parse = (s, fallback) => {
  try { return JSON.parse(s) } catch { return fallback }
}

async function snapshot(date) {
  const [players, stats, day] = await redis([
    ['GET', K.players],
    ['HGETALL', K.stats],
    ['HGETALL', K.day(date)],
  ])
  const list = parse(players, []) || []
  const st = hashToObj(stats)
  const dy = hashToObj(day)
  const today = laDate()
  const yesterday = laDate(-1)
  return {
    configured: true,
    date,
    players: list,
    today: Object.entries(dy).map(([id, v]) => ({ id, ...parse(v, {}) })),
    allTime: Object.entries(st).map(([id, v]) => {
      const s = parse(v, {})
      // A streak only counts if they played today or yesterday.
      const streak = s.last === today || s.last === yesterday ? s.streak || 0 : 0
      return { id, total: s.total || 0, days: s.days || 0, correct: s.correct || 0, best: s.best || 0, streak, last: s.last || null }
    }),
  }
}

export async function GET(request) {
  if (!creds()) return json({ configured: false, error: 'not_configured' }, 503)
  const date = new URL(request.url).searchParams.get('date')
  try {
    return json(await snapshot(isDate(date) ? date : laDate()))
  } catch (e) {
    return json({ error: 'storage_error' }, 502)
  }
}

export async function POST(request) {
  if (!creds()) return json({ configured: false, error: 'not_configured' }, 503)
  let body
  try { body = await request.json() } catch { return json({ error: 'bad_json' }, 400) }

  try {
    if (body.action === 'join') {
      const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 20)
      if (!name) return json({ error: 'name_required' }, 400)
      const [raw] = await redis([['GET', K.players]])
      const list = parse(raw, []) || []
      const existing = list.find((p) => p.name.toLowerCase() === name.toLowerCase())
      if (existing) return json({ player: existing, players: list })
      if (list.length >= MAX_PLAYERS) return json({ error: 'full', players: list }, 409)
      const player = { id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name }
      list.push(player)
      await redis([['SET', K.players, JSON.stringify(list)]])
      return json({ player, players: list })
    }

    if (body.action === 'score') {
      const { date, playerId } = body
      const score = Number(body.score), correct = Number(body.correct), ms = Number(body.ms)
      if (!isDate(date) || ![laDate(-1), laDate(), laDate(1)].includes(date)) return json({ error: 'bad_date' }, 400)
      if (!Number.isInteger(score) || score < 0 || score > 1000) return json({ error: 'bad_score' }, 400)
      if (!Number.isInteger(correct) || correct < 0 || correct > 10) return json({ error: 'bad_correct' }, 400)
      const [raw] = await redis([['GET', K.players]])
      const list = parse(raw, []) || []
      if (!list.some((p) => p.id === playerId)) return json({ error: 'unknown_player' }, 400)

      const entry = { score, correct, ms: Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null, at: Date.now() }
      // Only the first finished game of the day counts.
      const [added] = await redis([['HSETNX', K.day(date), playerId, JSON.stringify(entry)]])
      if (added === 1) {
        const [prev] = await redis([['HGET', K.stats, playerId]])
        const s = parse(prev, {}) || {}
        const streak = s.last === dayBefore(date) ? (s.streak || 0) + 1 : s.last === date ? s.streak || 1 : 1
        const next = {
          total: (s.total || 0) + score,
          days: (s.days || 0) + 1,
          correct: (s.correct || 0) + correct,
          best: Math.max(s.best || 0, score),
          streak,
          last: date,
        }
        await redis([['HSET', K.stats, playerId, JSON.stringify(next)]])
      }
      return json({ counted: added === 1, ...(await snapshot(date)) })
    }

    return json({ error: 'unknown_action' }, 400)
  } catch (e) {
    return json({ error: 'storage_error' }, 502)
  }
}
