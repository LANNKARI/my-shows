import { recordQuizAttempt, nextDailyStreak } from '../src/lib/daily-popcorn';
import { calendarRange, addDays, todayInZone, dayDate, validDay } from '../src/lib/calendar-dates';
import { syncShowSchedule, scheduleDue } from '../src/lib/release-schedule';
import { materializeReleases } from '../src/lib/release-notifications';
import { after, before, test } from 'node:test';
import { createServer, type Server } from 'node:http';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { config } from 'dotenv';
import { answerDuel, createDuel, publicDuel, type DuelState } from '../src/lib/higher-lower';
import { signProgressUndo, verifyProgressUndo, type ProgressUndo } from '../src/lib/progress-undo';

config({ path: '.env.local', quiet: true });
const schema = `test_security_${process.pid}_${Date.now()}`;
const database = new URL(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '');
if (!['127.0.0.1', 'localhost'].includes(database.hostname)) throw new Error('Security tests require a local PostgreSQL instance');
database.searchParams.set('schema', schema);
const databaseUrl = database.toString();
const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
const base = `http://127.0.0.1:${process.env.SECURITY_TEST_PORT || '3317'}`;
let server: ChildProcess | undefined;
let mailServer: Server;
const mailRequests: {message:{recipients:{email:string}[];body:{plaintext:string};track_links:number;track_read:number}}[]=[];
let mailFails=false;
let mailFailureCode=0;
let serverOutput = '';
let seeded = false;
let nextEnv: string | undefined;
const uploads: string[] = [];
const password = randomBytes(24).toString('base64url');
let alice: { id: string; username: string; email: string };
let bob: typeof alice;
let showId: number;
let ownLibraryId: number;
let ownProgressId: number;
let foreignProgressId: number;
let otherEpisodeId: number;

class Client {
  cookies = new Map<string, string>();
  async request(path: string, method = 'GET', body?: object | FormData | URLSearchParams) {
    const headers: Record<string, string> = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const raw = body instanceof FormData || body instanceof URLSearchParams;
    if (body && !raw) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, redirect: 'manual', body: body ? raw ? body as FormData | URLSearchParams : JSON.stringify(body) : undefined });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const pos = pair.indexOf('=');
      this.cookies.set(pair.slice(0, pos), pair.slice(pos + 1));
    }
    return res;
  }
  async login(user: typeof alice) {
    const csrf = await (await this.request('/api/auth/csrf')).json();
    await this.request('/api/auth/callback/credentials', 'POST', new URLSearchParams({ csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: base }));
    const session = await (await this.request('/api/auth/session')).json();
    assert.equal(session?.user?.id, user.id, 'real credentials session established');
  }
}
const guest = new Client();
const owner = new Client();
const other = new Client();

before(async () => {
  nextEnv = await readFile('next-env.d.ts', 'utf8').catch(() => undefined);
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  seeded = true;
  const setup = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate'], { env: { ...process.env, DATABASE_URL: databaseUrl }, encoding: 'utf8' });
  assert.equal(setup.status, 0, setup.stderr);
  // Exercise the additive migration against the pre-change schema as well.
  await prisma.$executeRawUnsafe('ALTER TABLE "User" DROP COLUMN "higherLowerState"');
  await prisma.$executeRawUnsafe(await readFile('prisma/migrations/20261022000000_secure_higher_lower_state/migration.sql', 'utf8'));
  // Exercise the calendar migration against a populated pre-calendar schema.
  const legacyUser = await prisma.user.create({ data: { email: 'migration@example.test', username: 'migration_fixture' } });
  const legacyShow = await prisma.show.create({ data: { name: 'Migration fixture', kind: 'series', episodes: { create: { season: 1, episode: 1 } } }, include: { episodes: true } });
  const legacyEntry = await prisma.userShow.create({ data: { userId: legacyUser.id, showId: legacyShow.id, dubbing: 'Сохранить' } });
  const legacyProgress = await prisma.episodeProgress.create({ data: { userShowId: legacyEntry.id, episodeId: legacyShow.episodes[0].id, watched: true, watchedAt: new Date('2025-01-02T10:00:00Z') } });
  // Verify the statistics migration preserves historical data and defaults it to legacy.
  await prisma.$executeRawUnsafe('ALTER TABLE "EpisodeProgress" DROP COLUMN "statisticsSource"');
  const statisticsMigration = await readFile('prisma/migrations/20261107000000_viewing_statistics/migration.sql', 'utf8');
  for (const statement of statisticsMigration.replace(/^--.*$/gm, '').split(';').map(s=>s.trim()).filter(Boolean)) await prisma.$executeRawUnsafe(statement);
  assert.equal((await prisma.episodeProgress.findUniqueOrThrow({where:{id:legacyProgress.id}})).statisticsSource, 'legacy');
  const calendarMigration = await readFile('prisma/migrations/20261026000000_release_calendar/migration.sql', 'utf8');
  await prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('DROP TABLE "ReleaseNotification"');
    await tx.$executeRawUnsafe('ALTER TABLE "User" DROP COLUMN "releaseNotificationsEnabled", DROP COLUMN "notifyNewShows", DROP COLUMN "notificationTimeZone"');
    await tx.$executeRawUnsafe('ALTER TABLE "UserShow" DROP COLUMN "notifyReleases", DROP COLUMN "notifySince"');
    await tx.$executeRawUnsafe('ALTER TABLE "Show" DROP COLUMN "calendarSyncedAt", DROP COLUMN "calendarAttemptedAt", DROP COLUMN "calendarSyncFrom", DROP COLUMN "calendarSyncTo"');
    await tx.$executeRawUnsafe('ALTER TABLE "Episode" DROP COLUMN "airDate", DROP COLUMN "name"');
    for (const statement of calendarMigration.replace(/^--.*$/gm, '').split(';').map(value => value.trim()).filter(value => value && !['BEGIN', 'COMMIT'].includes(value))) await tx.$executeRawUnsafe(statement);
  });
  assert.deepEqual(await prisma.episodeProgress.findUniqueOrThrow({ where: { id: legacyProgress.id } }), legacyProgress);
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: legacyEntry.id } })).dubbing, 'Сохранить');
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: legacyEntry.id } })).notifyReleases, false);
  const rls = await prisma.$queryRaw<{ relrowsecurity: boolean }[]>`SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${schema} AND c.relname = 'ReleaseNotification'`;
  assert.equal(rls[0].relrowsecurity, true);
  await prisma.$executeRawUnsafe('ALTER TABLE "User" DROP COLUMN "siteTheme"');
  await prisma.$executeRawUnsafe(await readFile('prisma/migrations/20261103010000_site_themes/migration.sql', 'utf8'));
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:legacyUser.id}})).siteTheme, null);
  await prisma.$executeRawUnsafe('ALTER TABLE "UserShow" DROP COLUMN "favoriteOrder"');
  await prisma.$executeRawUnsafe(await readFile('prisma/migrations/20261104000000_favorite_order/migration.sql', 'utf8'));
  // Cosmetic migration is additive and preserves existing balances and uploaded covers.
  await prisma.user.update({ where: { id: legacyUser.id }, data: { popcorn: 321, bannerUrl: 'https://example.test/cover.png' } });
  const cosmeticMigration = await readFile('prisma/migrations/20261027000000_popcorn_cosmetics/migration.sql', 'utf8');
  await prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('DROP TABLE "CosmeticPurchase"');
    await tx.$executeRawUnsafe('ALTER TABLE "User" DROP COLUMN "avatarFrame", DROP COLUMN "profileStyle"');
    for (const statement of cosmeticMigration.replace(/^--.*$/gm, '').split(';').map(value => value.trim()).filter(value => value && !['BEGIN', 'COMMIT'].includes(value))) await tx.$executeRawUnsafe(statement);
  });
  const preserved = await prisma.user.findUniqueOrThrow({ where: { id: legacyUser.id } });
  assert.equal(preserved.popcorn, 321); assert.equal(preserved.bannerUrl, 'https://example.test/cover.png');
  assert.equal(preserved.avatarFrame, 'frame-standard'); assert.equal(preserved.profileStyle, 'profile-standard');
  assert.deepEqual(await prisma.episodeProgress.findUniqueOrThrow({ where: { id: legacyProgress.id } }), legacyProgress);
  const cosmeticRls = await prisma.$queryRaw<{ relrowsecurity: boolean }[]>`SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${schema} AND c.relname = 'CosmeticPurchase'`;
  assert.equal(cosmeticRls[0].relrowsecurity, true);
  for (const [table, folder] of [['PersonalNote','20261027010000_personal_notes'],['LibraryImportJob','20261027020000_library_import'],['PopcornEntry','20261027030000_popcorn_economy']] as const) {
    if(table==='PopcornEntry')await prisma.$executeRawUnsafe('DROP TABLE "PopcornQuizRound"');
    await prisma.$executeRawUnsafe(`DROP TABLE "${table}"`);
    const migration=await readFile(`prisma/migrations/${folder}/migration.sql`,'utf8');
    await prisma.$transaction(async tx=>{for(const statement of migration.replace(/^--.*$/gm,'').split(';').map(v=>v.trim()).filter(v=>v&&!['BEGIN','COMMIT'].includes(v)))await tx.$executeRawUnsafe(statement);});
    const flags=await prisma.$queryRawUnsafe<{relrowsecurity:boolean}[]>('SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass',`"${table}"`);assert.equal(flags[0].relrowsecurity,true);
  }
  await prisma.$executeRawUnsafe('DROP TABLE "PendingRegistration"');
  await prisma.$executeRawUnsafe('DROP TABLE "AuthRateLimit"');
  const emailMigration=await readFile('prisma/migrations/20261101000000_email_verification/migration.sql','utf8');
  await prisma.$transaction(async tx=>{for(const statement of emailMigration.split(';').map(v=>v.trim()).filter(v=>v&&!['BEGIN','COMMIT'].includes(v)))await tx.$executeRawUnsafe(statement);});
  for(const table of ['PendingRegistration','AuthRateLimit']) {
    const flags=await prisma.$queryRawUnsafe<{relrowsecurity:boolean}[]>('SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass',`"${table}"`);assert.equal(flags[0].relrowsecurity,true);
  }
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:legacyUser.id}})).popcorn,321);
  assert.equal((await prisma.popcornEntry.findUniqueOrThrow({where:{userId_eventKey:{userId:legacyUser.id,eventKey:'opening'}}})).amount,321);
  await prisma.user.delete({ where: { id: legacyUser.id } }); await prisma.show.delete({ where: { id: legacyShow.id } });
  await prisma.$executeRawUnsafe('DROP TABLE "PromoRedemption"');
  await prisma.$executeRawUnsafe('DROP TABLE "PromoCode"');
  const promoMigration=await readFile('prisma/migrations/20261104010000_promo_codes/migration.sql','utf8');
  await prisma.$transaction(async tx=>{for(const statement of promoMigration.split(';').map(s=>s.trim()).filter(Boolean))await tx.$executeRawUnsafe(statement);});
  const cosmeticsPromoMigration = await readFile('prisma/migrations/20261221010000_cosmetic_promos/migration.sql','utf8');
  for (const statement of cosmeticsPromoMigration.split(';').map(s=>s.trim()).filter(Boolean)) await prisma.$executeRawUnsafe(statement);
  for(const table of ['PromoCode','PromoRedemption']) {
    const flags=await prisma.$queryRawUnsafe<{relrowsecurity:boolean}[]>('SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass',`"${table}"`);assert.equal(flags[0].relrowsecurity,true);
  }
  // Verify the account access migration against an existing populated app schema.
  for(const table of ['EditorialPick','AdminAudit','PremiumPeriod','UserRole','SiteRole','SiteOwner']) await prisma.$executeRawUnsafe(`DROP TABLE "${table}"`);
  await prisma.$executeRawUnsafe('ALTER TABLE "User" DROP COLUMN "premiumBonusTenths"');
  const accessMigration=await readFile('prisma/migrations/20261106000000_account_roles_premium/migration.sql','utf8');
  await prisma.$transaction(async tx=>{for(const statement of accessMigration.replace(/^--.*$/gm,'').split(';').map(s=>s.trim()).filter(Boolean))await tx.$executeRawUnsafe(statement);});
  const planLegacyUser=await prisma.user.create({data:{email:'plan-migration@example.test',username:'plan_legacy'}});
  const legacyPeriodId=randomUUID();
  await prisma.$executeRawUnsafe('INSERT INTO "PremiumPeriod" (id,"userId","requestKey","startsAt","endsAt",source) VALUES ($1,$2,$3,$4,$5,$6)',legacyPeriodId,planLegacyUser.id,randomUUID(),new Date(),new Date(Date.now()+86400000),'gift');
  await prisma.$executeRawUnsafe('ALTER TABLE "Friendship" DROP COLUMN "notificationReadAt"');
  const socialMigration=await readFile('prisma/migrations/20261107010000_premium_plans_social/migration.sql','utf8');
  for(const statement of socialMigration.split(';').map(s=>s.trim()).filter(Boolean))await prisma.$executeRawUnsafe(statement);
  const migratedPlan=await prisma.premiumPeriod.findUniqueOrThrow({where:{id:legacyPeriodId}});assert.equal(migratedPlan.durationDays,30);assert.equal(migratedPlan.activationBonus,500);await prisma.user.delete({where:{id:planLegacyUser.id}});
  for(const table of ['SiteOwner','SiteRole','UserRole','PremiumPeriod','AdminAudit','EditorialPick']) {
    const flags=await prisma.$queryRawUnsafe<{relrowsecurity:boolean}[]>('SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass',`"${table}"`);assert.equal(flags[0].relrowsecurity,true);
  }
  const passwordHash = await bcrypt.hash(password, 10);
  alice = await prisma.user.create({ data: { username: 'security_alice', email: 'alice@example.test', passwordHash } });
  bob = await prisma.user.create({ data: { username: 'security_bob', email: 'bob@example.test', passwordHash } });
  const show = await prisma.show.create({ data: { name: 'Security test series', kind: 'series', countries: [], studios: [], genres: [], creators: [], episodes: { create: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }] } }, include: { episodes: true } });
  showId = show.id;
  const ownLibrary = await prisma.userShow.create({ data: { userId: alice.id, showId, totalEpisodes: 2 } });
  ownLibraryId = ownLibrary.id;
  const foreignLibrary = await prisma.userShow.create({ data: { userId: bob.id, showId } });
  ownProgressId = (await prisma.episodeProgress.create({ data: { userShowId: ownLibrary.id, episodeId: show.episodes[0].id } })).id;
  foreignProgressId = (await prisma.episodeProgress.create({ data: { userShowId: foreignLibrary.id, episodeId: show.episodes[0].id } })).id;
  const otherShow = await prisma.show.create({ data: { name: 'Another test', kind: 'series', countries: [], studios: [], genres: [], creators: [], episodes: { create: { season: 1, episode: 1 } } }, include: { episodes: true } });
  otherEpisodeId = otherShow.episodes[0].id;
  mailServer=createServer((req,res)=>{let data="";req.on("data",chunk=>data+=chunk);req.on("end",()=>{res.setHeader("Content-Type","application/json");if(req.headers["x-api-key"]!=="fixture-email-key"){res.statusCode=401;res.end(JSON.stringify({status:"error"}));return;}mailRequests.push(JSON.parse(data));res.end(JSON.stringify(mailFails?{status:"error",code:mailFailureCode||undefined,message:"Sensitive provider details fixture"}:{status:"success",job_id:"fixture"}));});});
  await new Promise<void>(resolve=>mailServer.listen(0,"127.0.0.1",resolve));
  const mailPort=(mailServer.address() as {port:number}).port;
  server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', ...(process.env.TEST_NEXT_WEBPACK === '1' ? ['--webpack'] : []), '--hostname', '127.0.0.1', '--port', new URL(base).port], {
    detached: true,
    env: { ...process.env, DATABASE_URL: databaseUrl, AUTH_SECRET: randomBytes(32).toString('hex'), APP_URL:base, UNISENDER_GO_API_KEY:'fixture-email-key', EMAIL_FROM:'noreply@episyhub.space', EMAIL_FROM_NAME:'EpisyHub', UNISENDER_GO_API_URL:`http://127.0.0.1:${mailPort}/send`, TMDB_API_KEY: '', TMDB_READ_ACCESS_TOKEN: '', NEXT_PUBLIC_TMDB_API_KEY: '', NEXT_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Next startup timeout')), 45000);
    const capture = (data: Buffer) => {
      serverOutput += data.toString();
      if (serverOutput.includes('Ready in')) { clearTimeout(timer); resolve(); }
    };
    server!.stdout!.on('data', capture);
    server!.stderr!.on('data', capture);
    server!.once('exit', () => { clearTimeout(timer); reject(new Error('Next server failed to start')); });
    server!.once('error', reject);
  });
  assert.equal((await guest.request('/api/ping')).status, 200);
  await owner.login(alice);
  await other.login(bob);
}, { timeout: 60000 });

after(async () => {
  if (server?.pid && server.exitCode === null) {
    const exit = once(server, 'exit');
    process.kill(-server.pid, 'SIGTERM');
    await exit;
  }
  if(mailServer)await new Promise<void>(resolve=>mailServer.close(()=>resolve()));
  for (const file of uploads) await unlink(file).catch(() => undefined);
  if (nextEnv !== undefined) await writeFile('next-env.d.ts', nextEnv);
  if (seeded) await prisma.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
  await prisma.$disconnect();
});

test('anonymous requests cannot read or change private data even with accounts in the database', async () => {
  for (const path of ['/api/users/me', '/api/export', '/api/shows', '/api/user-shows', '/api/collections', '/api/higher-lower']) assert.equal((await guest.request(path)).status, 401, path);
  assert.equal((await guest.request('/api/users/me', 'PATCH', { name: 'intruder' })).status, 401);
  assert.equal((await guest.request(`/api/users/${alice.username}/banner`, 'POST', { bannerUrl: null })).status, 401);
  assert.equal((await guest.request('/api/higher-lower', 'POST', { action: 'cashout', currentBank: 999999 })).status, 401);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).name, null);
});

test('profile API exposes only safe fields and the logged-in identity', async () => {
  for (const [client, user] of [[owner, alice], [other, bob]] as const) {
    const response = await client.request('/api/users/me');
    assert.equal(response.status, 200);
    const profile = await response.json();
    assert.equal(profile.id, user.id);
    for (const field of ['passwordHash', 'higherLowerState', 'providerId', 'emailVerified']) assert.equal(field in profile, false, field);
  }
});

test('read-only library includes dropped titles, keeps personal ratings separate and remains owner-scoped', async () => {
  const show = await prisma.show.create({ data: { name: 'Archived library fixture', kind: 'series', countries: [], studios: [], genres: [], creators: [], tmdbRating: 9.8, episodes: { create: { season: 1, episode: 1 } } }, include: { episodes: true } });
  const entry = await prisma.userShow.create({ data: { userId: alice.id, showId: show.id, status: 'dropped', totalEpisodes: 0 } });
  const foreign = await prisma.userShow.create({ data: { userId: bob.id, showId: show.id, status: 'dropped' } });
  await prisma.rating.createMany({ data: [{ userShowId: entry.id, score: 10, episodeId: show.episodes[0].id }, { userShowId: entry.id, score: 6, episodeId: null }] });
  const response = await owner.request('/api/user-shows?status=library');
  assert.equal(response.status, 200);
  const data = await response.json();
  const item = data.find((item: { userShowId: number }) => item.userShowId === entry.id);
  assert.equal(item.status, 'dropped'); assert.equal(item.userRating, 6); assert.equal(item.tmdbRating, 9.8);
  assert.equal(data.some((item: { userShowId: number }) => item.userShowId === foreign.id), false);
  const after = await prisma.userShow.findUniqueOrThrow({ where: { id: entry.id } });
  assert.equal(after.totalEpisodes, 0); assert.equal(after.updatedAt.toISOString(), entry.updatedAt.toISOString());
  const legacy = await (await owner.request('/api/user-shows?status=all')).json();
  assert.equal(legacy.some((item: { userShowId: number }) => item.userShowId === entry.id), false);
  assert.equal((await guest.request('/api/user-shows?status=library')).status, 401);
  assert.equal((await owner.request('/api/user-shows?status=invalid')).status, 400);
});

test('tracker exposes the current revision and whole-title rating without counting foreign episodes', async () => {
  const f = await quickFixture();
  await prisma.rating.createMany({ data: [{ userShowId: f.entry.id, episodeId: f.show.episodes[0].id, score: 10 }, { userShowId: f.entry.id, episodeId: null, score: 6 }] });
  await prisma.episodeProgress.create({ data: { userShowId: f.entry.id, episodeId: otherEpisodeId, watched: true } });
  const response = await owner.request(`/api/user-shows/${f.show.id}`);
  assert.equal(response.status, 200);
  const tracker = await response.json();
  const record = await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } });
  assert.equal(tracker.userShow.id, f.entry.id);
  assert.equal(tracker.userShow.updatedAt, record.updatedAt.toISOString());
  assert.equal(tracker.userShow.userRating, 6);
  assert.equal(tracker.stats.watchedEpisodesCount, 0);
  const marked = await owner.request(f.path, 'POST', { action: 'mark', expectedUpdatedAt: tracker.userShow.updatedAt, expectedEpisodeId: tracker.seasons[0].episodes[0].id });
  assert.equal(marked.status, 200);
});

test('episode updates are scoped to the owning library record', async () => {
  assert.equal((await owner.request(`/api/user-shows/${ownLibraryId}/episodes/${foreignProgressId}`, 'PATCH', { watched: true })).status, 404);
  assert.equal((await prisma.episodeProgress.findUniqueOrThrow({ where: { id: foreignProgressId } })).watched, false);
  assert.equal((await owner.request(`/api/user-shows/${ownLibraryId}/episodes/${ownProgressId}`, 'PATCH', { watched: true })).status, 200);
  assert.equal((await prisma.episodeProgress.findUniqueOrThrow({ where: { id: ownProgressId } })).watched, true);
  assert.equal((await owner.request(`/api/user-shows/${showId}`, 'POST', { episodeId: otherEpisodeId, watched: true })).status, 404);
});

test('only the recipient can accept a pending friend request', async () => {
  assert.equal((await owner.request('/api/friendships', 'POST', { targetUserId: bob.id })).status, 200);
  assert.equal((await owner.request('/api/friendships', 'POST', { targetUserId: bob.id, action: 'accept' })).status, 403);
  assert.equal((await other.request('/api/friendships', 'POST', { targetUserId: alice.id, action: 'accept' })).status, 200);
  assert.equal((await prisma.friendship.findFirstOrThrow()).status, 'accepted');
});

test('personal banner changes are disabled for owners and guests while existing covers remain', async () => {
  const before=await prisma.user.findUniqueOrThrow({where:{id:alice.id}});
  for(const bannerUrl of [null,'https://example.test/new-cover.jpg','javascript:alert(1)'])assert.equal((await owner.request(`/api/users/${alice.username}/banner`,'POST',{bannerUrl})).status,403);
  const form=new FormData();form.set('file',new File(['bytes'],'cover.jpg',{type:'image/jpeg'}));
  assert.equal((await owner.request(`/api/users/${alice.username}/banner`,'POST',form)).status,403);
  assert.equal((await other.request(`/api/users/${alice.username}/banner`,'POST',{bannerUrl:null})).status,403);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:alice.id}})).bannerUrl,before.bannerUrl);
});

test('all library mutation routes reject invalid scores and statuses before writing', async () => {
  for (const body of [{ score: 999 }, { score: 7.5 }, { score: '9' }, { status: 'unrecognized_status' }]) {
    assert.equal((await owner.request(`/api/user-shows/${showId}`, 'PATCH', body)).status, 400);
    assert.equal((await owner.request('/api/user-shows', 'POST', { showId, ...body })).status, 400);
  }
  assert.equal((await owner.request(`/api/user-shows/${ownLibraryId}/ratings`, 'POST', { score: 7.5 })).status, 400);
  assert.equal((await owner.request(`/api/user-shows/${ownLibraryId}/ratings`, 'POST', { score: 9, episodeId: otherEpisodeId })).status, 404);
  assert.equal((await owner.request(`/api/user-shows/${showId}`, 'PATCH', { score: 9, status: 'completed' })).status, 200);
  assert.equal((await owner.request(`/api/user-shows/${showId}`, 'PATCH', { status: 'watching' })).status, 200);
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: ownLibraryId } })).isCompleted, false);
});

function state(round = 1, phase: DuelState['phase'] = 'question', bank = 0): DuelState {
  return { id: randomUUID(), day: new Date().toISOString().slice(0, 10), round, phase, bank, usedIds: [1, 2], leftMovie: { id: 1, title: 'Левый', posterUrl: '/left.jpg', rating: 5, year: '2000' }, rightMovie: { id: 2, title: 'Правый', posterUrl: '/right.jpg', rating: 9, year: '2010' } };
}
async function seedDuel(game: DuelState, attempts = 0) {
  await prisma.popcornEntry.deleteMany({where:{userId:alice.id,category:{in:['game','game-event']}}});
  await prisma.user.update({ where: { id: alice.id }, data: { higherLowerState: game, higherLowerAttempts: attempts, higherLowerCompleted: false, lastHigherLowerDate: new Date(), popcorn: 0 } });
}

test('game hides answers and resumes the same server round after reload', async () => {
  const game = state(); await seedDuel(game);
  for (let i = 0; i < 2; i++) {
    const res = await owner.request('/api/higher-lower?round=5'); assert.equal(res.status, 200);
    const data = await res.json(); assert.equal(data.roundId, game.id); assert.equal(data.round, 1);
    assert.equal('rating' in data.rightMovie, false); assert.equal('year' in data.rightMovie, false);
  }
});

test('a correct answer is validated by the server and cannot be replayed', async () => {
  const game = state(); await seedDuel(game);
  assert.equal((await owner.request('/api/higher-lower', 'POST', { action: 'cashout', roundId: game.id, currentBank: 999999 })).status, 400);
  const answer = await owner.request('/api/higher-lower', 'POST', { action: 'answer', roundId: game.id, choice: 'higher', currentBank: 999999 });
  assert.equal(answer.status, 200); const result = await answer.json();
  assert.equal(result.isCorrect, true); assert.equal(result.bank, 1); assert.equal(result.rightMovie.rating, 9);
  assert.equal((await owner.request('/api/higher-lower', 'POST', { action: 'answer', roundId: game.id, choice: 'higher' })).status, 409);
  assert.equal((await other.request('/api/higher-lower', 'POST', { action: 'cashout', roundId: result.roundId })).status, 409);
});

test('duel preview carries only posters and does not advance or inflate the bank', async () => {
  const game = state(1, 'answered', 1);
  game.upcoming = state(2);
  await seedDuel(game);
  const preview = await (await owner.request('/api/higher-lower')).json();
  assert.deepEqual(preview.preview, ['/left.jpg', '/right.jpg']);
  assert.equal('upcoming' in preview, false);
  assert.equal(preview.roundId, game.id);
  const next = await (await owner.request('/api/higher-lower', 'POST', { action: 'next', roundId: game.id })).json();
  assert.equal(next.roundId, game.upcoming.id);
  assert.equal(next.bank, 1);
  assert.equal('year' in next.rightMovie, false);
});

test('parallel cashouts pay the stored bank exactly once and ignore client amounts', async () => {
  const game = state(2, 'answered', 3); await seedDuel(game);
  const responses = await Promise.all(Array.from({ length: 5 }, () => owner.request('/api/higher-lower', 'POST', { action: 'cashout', roundId: game.id, currentBank: 999999 })));
  assert.equal(responses.filter(r => r.status === 200).length, 1);
  assert.equal(responses.filter(r => r.status === 409).length, 4);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
  assert.equal(user.popcorn, 3); assert.equal(user.higherLowerCompleted, true);
});

test('five rounds produce five popcorn and the last answer pays once', async () => {
  let bank = 0;
  for (let round = 1; round <= 5; round++) bank = answerDuel(state(round, 'question', bank), 'higher').state.bank;
  assert.equal(bank, 5);
  const game = state(5, 'question', 4); await seedDuel(game);
  const responses = await Promise.all([owner.request('/api/higher-lower', 'POST', { action: 'answer', roundId: game.id, choice: 'higher' }), owner.request('/api/higher-lower', 'POST', { action: 'answer', roundId: game.id, choice: 'higher' })]);
  assert.equal(responses.filter(r => r.status === 200).length, 1);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).popcorn, 5);
});

test('wrong answers consume attempts and prevent claiming a lost bank', async () => {
  const game = state(3, 'question', 3); await seedDuel(game, 4);
  const response = await owner.request('/api/higher-lower', 'POST', { action: 'answer', roundId: game.id, choice: 'lower' });
  assert.equal(response.status, 200); const result = await response.json();
  assert.equal(result.phase, 'failed'); assert.equal(result.bank, 0); assert.equal(result.attemptsLeft, 0);
  assert.equal((await owner.request('/api/higher-lower', 'POST', { action: 'cashout', roundId: result.roundId })).status, 409);
  assert.equal((await (await owner.request('/api/higher-lower')).json()).limitReached, false);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).popcorn, 0);
});

test('expired rounds cannot pay and missing TMDB fails without changing the balance', async () => {
  const game = { ...state(2, 'answered', 3), day: '2000-01-01' }; await seedDuel(game);
  assert.equal((await owner.request('/api/higher-lower', 'POST', { action: 'cashout', roundId: game.id })).status, 409);
  await prisma.user.update({ where: { id: alice.id }, data: { lastHigherLowerDate: new Date('2000-01-01') } });
  assert.equal((await owner.request('/api/higher-lower')).status, 503);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).popcorn, 0);
});

test('the navigation counter endpoint exists and private collections return a handled error', async () => {
  assert.equal((await owner.request('/api/users/counts')).status, 200);
  assert.equal((await owner.request('/api/collections/999999')).status, 404);
});

test('removing a planned title does not move it into watching or delete another user’s library', async () => {
  assert.equal((await guest.request(`/api/user-shows?showId=${showId}`, 'DELETE')).status, 401);
  assert.equal((await owner.request('/api/user-shows', 'POST', { showId, status: 'planned' })).status, 200);
  assert.equal((await owner.request(`/api/user-shows?showId=${showId}`, 'DELETE')).status, 200);
  assert.equal(await prisma.userShow.count({ where: { userId: alice.id, showId } }), 0);
  assert.equal(await prisma.userShow.count({ where: { userId: bob.id, showId } }), 1);
});

async function quickFixture(kind = 'series', totalEpisodes = 2, status = 'watching', episodes = 2) {
  const show = await prisma.show.create({ data: { name: 'Quick progress fixture', kind, countries: [], studios: [], genres: [], creators: [], episodes: { create: Array.from({ length: episodes }, (_, i) => ({ season: 1, episode: i + 1 })) } }, include: { episodes: { orderBy: { episode: 'asc' } } } });
  const entry = await prisma.userShow.create({ data: { userId: alice.id, showId: show.id, kind, status, totalEpisodes, dubbing: 'Сохранить озвучку', isFavorite: true } });
  const path = `/api/user-shows/${entry.id}/quick-progress`;
  const body = { action: 'mark', expectedUpdatedAt: entry.updatedAt.toISOString(), expectedEpisodeId: show.episodes[0]?.id };
  return { show, entry, path, body };
}

test('quick mark and undo restore the previous timestamp and flags exactly', async () => {
  const f = await quickFixture();
  await prisma.episodeProgress.create({ data: { userShowId: f.entry.id, episodeId: f.show.episodes[0].id, stoppedAt: '18:42', watched: false } });
  const response = await fetch(base + f.path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie: [...owner.cookies].map(([key, value]) => `${key}=${value}`).join('; ') }, body: JSON.stringify(f.body) });
  assert.equal(response.status, 200); const marked = await response.json();
  assert.equal(marked.item.status, 'watching'); assert.equal(marked.item.progress[0].watched, true); assert.equal(marked.item.progress[0].stoppedAt, null); assert.ok(marked.item.progress[0].watchedAt);
  const undo = await owner.request(f.path, 'POST', { action: 'undo', token: marked.undoToken });
  assert.equal(undo.status, 200);
  const restored = await prisma.episodeProgress.findFirstOrThrow({ where: { userShowId: f.entry.id } });
  assert.equal(restored.watched, false); assert.equal(restored.stoppedAt, '18:42'); assert.equal(restored.watchedAt, null);
  const entry = await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } });
  assert.equal(entry.status, 'watching'); assert.equal(entry.isCompleted, false); assert.equal(entry.dubbing, 'Сохранить озвучку'); assert.equal(entry.isFavorite, true);
  assert.equal((await owner.request(f.path, 'POST', { action: 'undo', token: marked.undoToken })).status, 409);
});

test('parallel duplicate marks update one episode only', async () => {
  const f = await quickFixture();
  const responses = await Promise.all(Array.from({ length: 5 }, () => owner.request(f.path, 'POST', f.body)));
  assert.equal(responses.filter(r => r.status === 200).length, 1); assert.equal(responses.filter(r => r.status === 409).length, 4);
  assert.equal(await prisma.episodeProgress.count({ where: { userShowId: f.entry.id, watched: true } }), 1);
  assert.equal((await owner.request(f.path, 'POST', f.body)).status, 409);
});

test('quick progress rejects guests, other owners, wrong episode IDs and cross-origin writes', async () => {
  const f = await quickFixture();
  assert.equal((await guest.request(f.path, 'POST', f.body)).status, 401);
  assert.equal((await other.request(f.path, 'POST', f.body)).status, 404);
  assert.equal((await owner.request(f.path, 'POST', { ...f.body, expectedEpisodeId: otherEpisodeId })).status, 409);
  assert.equal((await owner.request('/api/user-shows/invalid/quick-progress', 'POST', f.body)).status, 400);
  const foreignOrigin = await fetch(base + f.path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://untrusted.example', Cookie: [...owner.cookies].map(([key, value]) => `${key}=${value}`).join('; ') }, body: JSON.stringify(f.body) });
  assert.equal(foreignOrigin.status, 403);
  assert.equal(await prisma.episodeProgress.count({ where: { userShowId: f.entry.id } }), 0);
});

test('last episode completes the series and undo removes only the newly-created progress', async () => {
  const f = await quickFixture('series', 1, 'watching', 1);
  const response = await owner.request(f.path, 'POST', f.body); assert.equal(response.status, 200); const result = await response.json();
  assert.equal(result.item.status, 'completed'); assert.equal(result.item.progress.length, 1);
  assert.equal((await owner.request(f.path, 'POST', { action: 'undo', token: result.undoToken })).status, 200);
  assert.equal(await prisma.episodeProgress.count({ where: { userShowId: f.entry.id } }), 0);
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } })).status, 'watching');
});

test('partial catalog data cannot prematurely complete a series or mark an unloaded episode', async () => {
  const f = await quickFixture('series', 2, 'watching', 1);
  // Исторически ошибочная ссылка на серию другого тайтла не завершает этот сериал.
  await prisma.episodeProgress.create({ data: { userShowId: f.entry.id, episodeId: otherEpisodeId, watched: true } });
  const response = await owner.request(f.path, 'POST', f.body); assert.equal(response.status, 200); const result = await response.json();
  assert.equal(result.item.status, 'watching');
  assert.equal((await owner.request(f.path, 'POST', { ...f.body, expectedUpdatedAt: result.item.updatedAt })).status, 409);
  const unloaded = await quickFixture('series', 10, 'watching', 0);
  assert.equal((await owner.request(unloaded.path, 'POST', unloaded.body)).status, 409);
});

test('movies with or without episode rows support completion and exact undo from planned', async () => {
  for (const episodes of [0, 1]) {
    const f = await quickFixture('movie', 1, 'planned', episodes);
    if (episodes) await prisma.episodeProgress.create({ data: { userShowId: f.entry.id, episodeId: f.show.episodes[0].id, stoppedAt: '10:15' } });
    const response = await owner.request(f.path, 'POST', f.body); assert.equal(response.status, 200); const result = await response.json();
    assert.equal(result.item.status, 'completed');
    if (episodes) { assert.equal(result.item.progress[0].watched, true); assert.equal(result.item.progress[0].stoppedAt, null); }
    assert.equal((await owner.request(f.path, 'POST', { action: 'undo', token: result.undoToken })).status, 200);
    const entry = await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id }, include: { progress: true } });
    assert.equal(entry.status, 'planned'); assert.equal(entry.isCompleted, false);
    assert.equal(entry.progress.length, episodes);
    if (episodes) { assert.equal(entry.progress[0].watched, false); assert.equal(entry.progress[0].stoppedAt, '10:15'); }
    assert.equal(await prisma.episode.count({ where: { showId: f.show.id } }), 1);
  }
});

test('undo cannot overwrite later tracker edits, even when parent updatedAt was unchanged', async () => {
  const f = await quickFixture(); const response = await owner.request(f.path, 'POST', f.body); assert.equal(response.status, 200); const result = await response.json();
  await prisma.episodeProgress.create({ data: { userShowId: f.entry.id, episodeId: f.show.episodes[1].id, stoppedAt: '03:00' } });
  assert.equal((await owner.request(f.path, 'POST', { action: 'undo', token: result.undoToken })).status, 409);
  const progress = await prisma.episodeProgress.findMany({ where: { userShowId: f.entry.id }, orderBy: { episodeId: 'asc' } });
  assert.equal(progress[0].watched, true); assert.equal(progress[1].stoppedAt, '03:00');
});

test('manual episode routes require the full catalog before completing and preserve watch dates', async () => {
  const f = await quickFixture();
  const first = await prisma.episodeProgress.create({ data: { userShowId: f.entry.id, episodeId: f.show.episodes[0].id, stoppedAt: '12:10' } });
  const path = `/api/user-shows/${f.entry.id}/episodes/${first.id}`;
  assert.equal((await owner.request(path, 'PATCH', { watched: true })).status, 200);
  let record = await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id }, include: { progress: true } });
  assert.equal(record.status, 'watching'); assert.equal(record.isCompleted, false);
  const watchedAt = record.progress[0].watchedAt?.toISOString(); assert.ok(watchedAt); assert.equal(record.progress[0].stoppedAt, null);
  assert.equal((await owner.request(`/api/user-shows/${f.show.id}`, 'POST', { episodeId: f.show.episodes[0].id, watched: true })).status, 200);
  assert.equal((await prisma.episodeProgress.findUniqueOrThrow({ where: { id: first.id } })).watchedAt?.toISOString(), watchedAt);
  assert.equal((await owner.request(`/api/user-shows/${f.show.id}`, 'POST', { episodeId: f.show.episodes[1].id, watched: true })).status, 200);
  record = await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id }, include: { progress: true } });
  assert.equal(record.status, 'completed'); assert.equal(record.isCompleted, true);
  assert.equal((await owner.request(path, 'PATCH', { watched: false })).status, 200);
  record = await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id }, include: { progress: true } });
  assert.equal(record.status, 'watching'); assert.equal(record.isCompleted, false);
  assert.equal(record.progress.find(progress => progress.id === first.id)?.watchedAt, null);
});

test('season marks are atomic, complete only the entire show, and clear dates when removed', async () => {
  const f = await quickFixture('series', 4, 'watching', 4);
  await prisma.episode.update({ where: { id: f.show.episodes[2].id }, data: { season: 2, episode: 1 } });
  await prisma.episode.update({ where: { id: f.show.episodes[3].id }, data: { season: 2, episode: 2 } });
  const path = `/api/user-shows/${f.show.id}`;
  const one = await owner.request(path, 'POST', { seasonNumber: 1, markSeasonWatched: true }); assert.equal(one.status, 200);
  assert.equal((await one.json()).item.status, 'watching');
  const two = await owner.request(path, 'POST', { seasonNumber: 2, markSeasonWatched: true }); assert.equal(two.status, 200);
  assert.equal((await two.json()).item.status, 'completed');
  let progress = await prisma.episodeProgress.findMany({ where: { userShowId: f.entry.id } });
  assert.equal(progress.length, 4); assert.ok(progress.every(value => value.watched && value.watchedAt && value.stoppedAt === null));
  assert.equal((await owner.request(path, 'POST', { seasonNumber: 1, markSeasonWatched: false })).status, 200);
  const tracker = await (await owner.request(path)).json();
  assert.equal(tracker.userShow.status, 'watching'); assert.equal(tracker.userShow.isCompleted, false); assert.equal(tracker.stats.watchedEpisodesCount, 2); assert.equal(tracker.stats.progressPercent, 50);
  progress = await prisma.episodeProgress.findMany({ where: { userShowId: f.entry.id, episodeId: { in: f.show.episodes.slice(0, 2).map(episode => episode.id) } } });
  assert.ok(progress.every(value => !value.watched && value.watchedAt === null));
});

test('explicit completion marks episodes, metadata preserves status, and watching never silently resets progress', async () => {
  const f = await quickFixture('series', 2, 'planned');
  const path = `/api/user-shows/${f.show.id}`;
  assert.equal((await owner.request('/api/user-shows', 'POST', { showId: f.show.id, status: 'completed' })).status, 200);
  const initial = await prisma.episodeProgress.findMany({ where: { userShowId: f.entry.id }, orderBy: { episodeId: 'asc' } });
  assert.equal(initial.length, 2); assert.ok(initial.every(progress => progress.watched && progress.watchedAt));
  assert.equal((await owner.request(path, 'PATCH', { status: 'completed' })).status, 200);
  assert.deepEqual((await prisma.episodeProgress.findMany({ where: { userShowId: f.entry.id }, orderBy: { episodeId: 'asc' } })).map(progress => progress.watchedAt), initial.map(progress => progress.watchedAt));
  assert.equal((await owner.request('/api/user-shows', 'POST', { showId: f.show.id, score: 8, isFavorite: false })).status, 200);
  let record = await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } }); assert.equal(record.status, 'completed'); assert.equal(record.isCompleted, true);
  assert.equal((await owner.request(path, 'PATCH', { status: 'watching' })).status, 200);
  record = await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } }); assert.equal(record.status, 'watching'); assert.equal(record.isCompleted, false);
  assert.equal(await prisma.episodeProgress.count({ where: { userShowId: f.entry.id, watched: true } }), 2);
  assert.equal((await owner.request('/api/wishlist', 'POST', { showId: f.show.id })).status, 200);
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } })).status, 'watching');
});

test('time-only saves preserve status and old dates, and positive progress starts a planned title', async () => {
  const f = await quickFixture('series', 2, 'planned'); const path = `/api/user-shows/${f.show.id}`;
  assert.equal((await owner.request(path, 'POST', { episodeId: f.show.episodes[0].id, stoppedAt: '10:15' })).status, 200);
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } })).status, 'planned');
  assert.equal((await owner.request(path, 'POST', { episodeId: f.show.episodes[0].id, watched: true })).status, 200);
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } })).status, 'watching');
  assert.equal((await owner.request(path, 'POST', { episodeId: f.show.episodes[0].id, stoppedAt: '20:00' })).status, 409);
  const previous = await prisma.episodeProgress.findFirstOrThrow({ where: { userShowId: f.entry.id, episodeId: f.show.episodes[0].id } });
  assert.equal(previous.stoppedAt, null); assert.ok(previous.watchedAt);
  assert.equal((await owner.request(path, 'PATCH', { status: 'dropped' })).status, 200);
  assert.equal((await owner.request(path, 'POST', { episodeId: f.show.episodes[1].id, stoppedAt: '01:02:03' })).status, 200);
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } })).status, 'dropped');
  await prisma.episodeProgress.update({ where: { id: previous.id }, data: { watchedAt: null } });
  assert.equal((await owner.request(path, 'POST', { episodeId: f.show.episodes[0].id, watched: true })).status, 200);
  assert.equal((await prisma.episodeProgress.findUniqueOrThrow({ where: { id: previous.id } })).watchedAt, null);
});

test('invalid progress cannot create a library entry or partially modify a season', async () => {
  const f = await quickFixture(); await prisma.userShow.delete({ where: { id: f.entry.id } });
  const path = `/api/user-shows/${f.show.id}`;
  for (const body of [null, [], {}, { episodeId: f.show.episodes[0].id, watched: 'false' }, { episodeId: f.show.episodes[0].id, watched: 1 }, { episodeId: f.show.episodes[0].id, stoppedAt: '10:99' }, { seasonNumber: 1, markSeasonWatched: 'true' }, { seasonNumber: 1, markSeasonWatched: true, episodeId: f.show.episodes[0].id }]) assert.equal((await owner.request(path, 'POST', body as object)).status, 400);
  assert.equal((await owner.request(path, 'POST', { seasonNumber: 999, markSeasonWatched: true })).status, 404);
  assert.equal((await owner.request(path, 'POST', { episodeId: otherEpisodeId, watched: true })).status, 404);
  assert.equal(await prisma.userShow.count({ where: { userId: alice.id, showId: f.show.id } }), 0);
});

test('missing catalog blocks explicit completion and rolls back all changes', async () => {
  for (const episodes of [0, 1]) {
    const f = await quickFixture('series', 2, 'planned', episodes);
    assert.equal((await owner.request(`/api/user-shows/${f.show.id}`, 'PATCH', { status: 'completed', score: 10 })).status, 409);
    const record = await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id }, include: { progress: true, ratings: true } });
    assert.equal(record.status, 'planned'); assert.equal(record.isCompleted, false); assert.equal(record.progress.length, 0); assert.equal(record.ratings.length, 0);
  }
});

test('film completion creates a dated canonical progress and quick marks preserve existing dates', async () => {
  const film = await quickFixture('movie', 1, 'planned', 0);
  const response = await owner.request(`/api/user-shows/${film.show.id}`, 'PATCH', { status: 'completed' }); assert.equal(response.status, 200);
  const record = await prisma.userShow.findUniqueOrThrow({ where: { id: film.entry.id }, include: { progress: true } });
  assert.equal(record.progress.length, 1); assert.ok(record.progress[0].watchedAt); assert.equal(record.progress[0].watched, true);
  const f = await quickFixture('movie', 2, 'watching', 2); const oldDate = new Date('2025-01-02T10:00:00.000Z');
  await prisma.episodeProgress.create({ data: { userShowId: f.entry.id, episodeId: f.show.episodes[0].id, watched: true, watchedAt: oldDate } });
  const quick = await owner.request(f.path, 'POST', f.body); assert.equal(quick.status, 200);
  const progress = await prisma.episodeProgress.findMany({ where: { userShowId: f.entry.id }, orderBy: { episodeId: 'asc' } });
  assert.equal(progress[0].watchedAt?.toISOString(), oldDate.toISOString()); assert.ok(progress[1].watchedAt);
});

test('manual writes invalidate an earlier quick undo and concurrent routes remain consistent', async () => {
  const f = await quickFixture();
  const marked = await owner.request(f.path, 'POST', f.body); assert.equal(marked.status, 200); const undo = await marked.json();
  assert.equal((await owner.request(`/api/user-shows/${f.show.id}`, 'POST', { episodeId: f.show.episodes[1].id, watched: true })).status, 200);
  assert.equal((await owner.request(f.path, 'POST', { action: 'undo', token: undo.undoToken })).status, 409);
  const parallel = await quickFixture(); const path = `/api/user-shows/${parallel.show.id}`; const body = { seasonNumber: 1, markSeasonWatched: true };
  const responses = await Promise.all([owner.request(path, 'POST', body), owner.request(parallel.path, 'POST', parallel.body)]);
  assert.ok(responses.every(response => [200, 409].includes(response.status)));
  if (responses[0].status === 409) assert.equal((await owner.request(path, 'POST', body)).status, 200);
  const record = await prisma.userShow.findUniqueOrThrow({ where: { id: parallel.entry.id }, include: { progress: true } });
  assert.equal(record.status, 'completed'); assert.equal(record.isCompleted, true); assert.equal(record.progress.length, 2); assert.ok(record.progress.every(progress => progress.watched && progress.watchedAt));
});

test('friend activity uses catalog totals and excludes progress for another show', async () => {
  const f = await quickFixture('series', 10, 'watching', 2);
  await prisma.episodeProgress.createMany({ data: [{ userShowId: f.entry.id, episodeId: f.show.episodes[0].id, watched: true, watchedAt: new Date() }, { userShowId: f.entry.id, episodeId: otherEpisodeId, watched: true, watchedAt: new Date() }] });
  const response = await other.request('/api/friends/activity'); assert.equal(response.status, 200);
  const activity = (await response.json()).find((entry: { title: { id: number } }) => entry.title.id === f.show.id);
  assert.ok(activity); assert.equal(activity.progress.watched, 1); assert.equal(activity.progress.total, 10);
  assert.equal(activity.inLibrary, false);
  const plan = {showId:f.show.id,status:'planned',onlyIfMissing:true};
  assert.equal((await other.request('/api/user-shows','POST',plan)).status,200);
  assert.equal((await prisma.userShow.findUniqueOrThrow({where:{userId_showId:{userId:bob.id,showId:f.show.id}}})).status,'planned');
  const refreshed=await (await other.request('/api/friends/activity')).json();
  assert.equal(refreshed.find((a:{title:{id:number}})=>a.title.id===f.show.id).inLibrary,true);
  assert.equal((await owner.request('/api/user-shows','POST',plan)).status,200);
  assert.equal((await prisma.userShow.findUniqueOrThrow({where:{id:f.entry.id}})).status,'watching');
  assert.equal((await owner.request('/api/friendships?relation=pending_sent&userId='+bob.id,'DELETE')).status,409);
  assert.equal((await prisma.friendship.findFirstOrThrow()).status,'accepted');
});

test('profile, achievements and leaderboard agree without counting films or foreign episodes as series', async () => {
  const f = await quickFixture('series', 10, 'dropped', 2);
  await prisma.episodeProgress.createMany({ data: [{ userShowId: f.entry.id, episodeId: f.show.episodes[0].id, watched: true }, { userShowId: f.entry.id, episodeId: otherEpisodeId, watched: true }] });
  const profile = await (await owner.request(`/api/users/${alice.username}`)).json();
  const achievements = await (await owner.request(`/api/users/${alice.username}/achievements`)).json();
  const leaderboard = await (await owner.request('/api/top')).json();
  const top = leaderboard.find((user: { id: string }) => user.id === alice.id);
  const entries = await prisma.userShow.findMany({ where: { userId: alice.id }, include: { show: { include: { episodes: true } }, progress: true } });
  const expected = entries.filter(entry => entry.show.kind === 'series').reduce((sum, entry) => sum + entry.progress.filter(progress => progress.watched && entry.show.episodes.some(episode => episode.id === progress.episodeId)).length, 0);
  for (const id of ['beginner', 'avid', 'marathoner']) {
    const inProfile = profile.achievements.find((achievement: { id: string }) => achievement.id === id);
    const separate = achievements.find((achievement: { id: string }) => achievement.id === id);
    assert.equal(inProfile.current, Math.min(expected, inProfile.target)); assert.equal(separate.current, Math.min(expected, separate.target));
    const inTop = top.achievements.find((achievement: { id: string }) => achievement.id === id);
    if (inTop) assert.equal(inTop.current, Math.min(expected, inTop.target));
  }
  assert.equal(top.completedCount, profile.stats.totalCompleted);
  const addedSeries = await prisma.userShow.count({ where: { userId: alice.id, status: { in: ["watching", "completed"] }, show: { kind: "series" } } });
  assert.equal(profile.stats.addedSeriesCount, addedSeries);
  assert.equal(profile.achievements.find((a: {id: string}) => a.id === "bibliophile").current, Math.min(50, addedSeries));
  assert.equal((await (await owner.request(`/api/user-shows/${f.show.id}`)).json()).stats.watchedEpisodesCount, 1);
});

test('large seasons use one atomic save while preserving existing known and unknown dates', async () => {
  const f = await quickFixture('series', 500, 'watching', 500);
  const oldDate = new Date('2025-03-04T10:00:00.000Z');
  await prisma.episodeProgress.createMany({ data: [{ userShowId: f.entry.id, episodeId: f.show.episodes[0].id, watched: true, watchedAt: oldDate }, { userShowId: f.entry.id, episodeId: f.show.episodes[1].id, watched: true, watchedAt: null }] });
  const response = await owner.request(`/api/user-shows/${f.show.id}`, 'POST', { seasonNumber: 1, markSeasonWatched: true });
  assert.equal(response.status, 200);
  const result = await response.json(); assert.equal(result.item.status, 'completed'); assert.equal(result.item.progress.length, 500);
  assert.equal(result.item.progress.find((progress: { episodeId: number }) => progress.episodeId === f.show.episodes[0].id).watchedAt, oldDate.toISOString());
  assert.equal(result.item.progress.find((progress: { episodeId: number }) => progress.episodeId === f.show.episodes[1].id).watchedAt, null);
  assert.equal(result.item.progress.filter((progress: { watched: boolean; watchedAt: string | null }) => progress.watched && progress.watchedAt).length, 499);
});

test('undo tokens are bound to owner and library record, and modified tokens fail', async () => {
  const f = await quickFixture(); const response = await owner.request(f.path, 'POST', f.body); assert.equal(response.status, 200); const result = await response.json();
  assert.equal((await other.request(f.path, 'POST', { action: 'undo', token: result.undoToken })).status, 400);
  assert.equal((await owner.request(`/api/user-shows/${ownLibraryId}/quick-progress`, 'POST', { action: 'undo', token: result.undoToken })).status, 400);
  assert.equal((await owner.request(f.path, 'POST', { action: 'undo', token: `a${result.undoToken.slice(1)}` })).status, 400);
  assert.equal((await owner.request(f.path, 'POST', { action: 'undo', token: `${result.undoToken}!` })).status, 400);
});

test('undo signatures expire and cannot be verified with a different key', () => {
  const payload: ProgressUndo = { version: 1, userId: 'fixture', userShowId: 1, expiresAt: 2000, before: { status: 'watching', isCompleted: false }, progress: [], fingerprint: 'fixture' };
  const token = signProgressUndo(payload, 'test-only-signing-key');
  assert.ok(verifyProgressUndo(token, 'test-only-signing-key', 1000));
  assert.equal(verifyProgressUndo(token, 'test-only-signing-key', 2000), null);
  assert.equal(verifyProgressUndo(token, 'different-test-key', 1000), null);
});

const calendarToday = () => todayInZone('UTC');
const calendarQuery = () => `from=${addDays(calendarToday(), -7)}&to=${addDays(calendarToday(), 7)}`;

test('calendar dates remain day-only across DST, year boundaries and timezone differences', () => {
  assert.equal(todayInZone('Asia/Yekaterinburg', new Date('2026-10-25T21:00:00Z')), '2026-10-26');
  assert.equal(todayInZone('America/Los_Angeles', new Date('2026-10-26T01:00:00Z')), '2026-10-25');
  assert.deepEqual(calendarRange('2026-11-01', 'week'), { from: '2026-10-26', to: '2026-11-01' });
  assert.deepEqual(calendarRange('2026-10-28', 'month'), { from: '2026-09-28', to: '2026-11-01' });
  assert.equal(addDays('2026-12-31', 1), '2027-01-01'); assert.equal(validDay('2026-02-31'), false);
});

test('calendar, notifications and subscription APIs require auth and validate ranges and input', async () => {
  for (const path of [`/api/calendar?${calendarQuery()}`, '/api/notifications', '/api/release-preferences']) assert.equal((await guest.request(path)).status, 401);
  assert.equal((await guest.request('/api/release-preferences', 'PATCH', { releaseNotificationsEnabled: false })).status, 401);
  assert.equal((await guest.request('/api/notifications', 'PATCH', { all: true, throughId: 0 })).status, 401);
  for (const query of ['from=2026-02-31&to=2026-03-02', 'from=2026-01-01&to=2026-12-31', 'from=2026-10-29&to=2026-10-01', `${calendarQuery()}&status=invalid`]) assert.equal((await owner.request(`/api/calendar?${query}`)).status, 400);
  assert.equal((await owner.request('/api/notifications?timeZone=invalid-zone')).status, 400);
  assert.equal((await owner.request('/api/notifications?cursor=not-a-number')).status, 400);
  assert.equal((await owner.request('/api/release-preferences', 'PATCH', { notifyNewShows: 'true' })).status, 400);
  assert.equal((await owner.request('/api/release-preferences', 'PATCH', { userShowId: 1, notifyReleases: 'true' })).status, 400);
  assert.equal((await owner.request(`/api/calendar/sync?${calendarQuery()}`, 'POST', { showIds: [1, 2, 3] })).status, 400);
});

test('calendar is owner-scoped, includes date-only releases and keeps films and unknown dates out', async () => {
  const f = await quickFixture('series', 2, 'watching', 2);
  const today = calendarToday(); await prisma.episode.update({ where: { id: f.show.episodes[0].id }, data: { airDate: dayDate(today) } });
  const hidden = await prisma.show.create({ data: { name: 'Only Bob', kind: 'series', episodes: { create: { season: 1, episode: 1, airDate: dayDate(today) } } } });
  await prisma.userShow.create({ data: { userId: bob.id, showId: hidden.id } });
  const film = await quickFixture('movie', 1, 'watching', 1); await prisma.episode.update({ where: { id: film.show.episodes[0].id }, data: { airDate: dayDate(today) } });
  const response = await owner.request(`/api/calendar?${calendarQuery()}`); assert.equal(response.status, 200); assert.match(response.headers.get('cache-control')!, /no-store/);
  const result = await response.json(); const events = result.events.filter((event: { showId: number }) => event.showId === f.show.id);
  assert.equal(events.length, 1); assert.equal(events[0].date, today); assert.equal(events[0].userShowId, f.entry.id);
  assert.equal(result.events.some((event: { showId: number }) => [hidden.id, film.show.id].includes(event.showId)), false);
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } })).updatedAt.toISOString(), f.entry.updatedAt.toISOString());
});

test('subscriptions are owner-scoped, idempotent, reject films and preserve progress revision for undo', async () => {
  const f = await quickFixture();
  const body = { userShowId: f.entry.id, notifyReleases: true, timeZone: 'Asia/Yekaterinburg' };
  assert.equal((await other.request('/api/release-preferences', 'PATCH', body)).status, 404);
  assert.equal((await owner.request('/api/release-preferences', 'PATCH', body)).status, 200);
  const first = await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } });
  assert.equal(first.notifyReleases, true); assert.equal(first.notifySince?.toISOString().slice(0, 10), todayInZone('Asia/Yekaterinburg'));
  assert.equal(first.updatedAt.toISOString(), f.entry.updatedAt.toISOString());
  assert.equal((await owner.request('/api/release-preferences', 'PATCH', body)).status, 200);
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } })).notifySince?.toISOString(), first.notifySince?.toISOString());
  const marked = await owner.request(f.path, 'POST', f.body); assert.equal(marked.status, 200); const token = (await marked.json()).undoToken;
  assert.equal((await owner.request('/api/release-preferences', 'PATCH', { ...body, notifyReleases: false })).status, 200);
  assert.equal((await owner.request(f.path, 'POST', { action: 'undo', token })).status, 200);
  const film = await quickFixture('movie', 1, 'watching', 1);
  assert.equal((await owner.request('/api/release-preferences', 'PATCH', { ...body, userShowId: film.entry.id })).status, 404);
  const foreignOrigin = await fetch(base + '/api/release-preferences', { method: 'PATCH', headers: { 'Content-Type': 'application/json', Origin: 'https://untrusted.example', Cookie: [...owner.cookies].map(([key, value]) => `${key}=${value}`).join('; ') }, body: JSON.stringify(body) });
  assert.equal(foreignOrigin.status, 403);
});

test('release notifications deduplicate, respect subscription start, watched episodes and global disable', async () => {
  const today = calendarToday(); const f = await quickFixture('series', 4, 'watching', 4);
  await prisma.userShow.update({ where: { id: f.entry.id }, data: { notifyReleases: true, notifySince: dayDate(today) } });
  for (const [index, day] of [addDays(today, -1), today, addDays(today, 1), today].entries()) await prisma.episode.update({ where: { id: f.show.episodes[index].id }, data: { airDate: dayDate(day) } });
  await prisma.episodeProgress.create({ data: { userShowId: f.entry.id, episodeId: f.show.episodes[3].id, watched: true } });
  await Promise.all([materializeReleases(alice.id, today, prisma), materializeReleases(alice.id, today, prisma)]);
  let notices = await prisma.releaseNotification.findMany({ where: { userShowId: f.entry.id } });
  assert.equal(notices.length, 1); assert.equal(notices[0].episodeId, f.show.episodes[1].id);
  assert.equal((await owner.request('/api/release-preferences', 'PATCH', { releaseNotificationsEnabled: false })).status, 200);
  await materializeReleases(alice.id, addDays(today, 1), prisma);
  assert.equal(await prisma.releaseNotification.count({ where: { userShowId: f.entry.id } }), 1);
  assert.equal((await owner.request('/api/release-preferences', 'PATCH', { releaseNotificationsEnabled: true })).status, 200);
  await materializeReleases(alice.id, addDays(today, 1), prisma);
  notices = await prisma.releaseNotification.findMany({ where: { userShowId: f.entry.id } }); assert.equal(notices.length, 2);
});

test('read state belongs to its owner, bulk read stops at the viewed snapshot, postponed dates are hidden', async () => {
  const today = calendarToday(), f = await quickFixture('series', 3, 'watching', 3);
  await prisma.userShow.update({ where: { id: f.entry.id }, data: { notifyReleases: true, notifySince: dayDate(today) } });
  for (const episode of f.show.episodes) await prisma.episode.update({ where: { id: episode.id }, data: { airDate: dayDate(today) } });
  await materializeReleases(alice.id, today, prisma);
  const rows = await prisma.releaseNotification.findMany({ where: { userShowId: f.entry.id }, orderBy: { id: 'asc' } });
  assert.equal((await other.request('/api/notifications', 'PATCH', { ids: [rows[0].id] })).status, 404);
  assert.equal((await owner.request('/api/notifications', 'PATCH', { all: true, throughId: rows[1].id })).status, 200);
  assert.ok((await prisma.releaseNotification.findUniqueOrThrow({ where: { id: rows[0].id } })).readAt);
  assert.equal((await prisma.releaseNotification.findUniqueOrThrow({ where: { id: rows[2].id } })).readAt, null);
  await prisma.episode.update({ where: { id: f.show.episodes[2].id }, data: { airDate: dayDate(addDays(today, 5)) } });
  let inbox = await (await owner.request('/api/notifications')).json();
  assert.equal(inbox.items.some((item: { id: number }) => item.id === rows[2].id), false);
  await prisma.episode.update({ where: { id: f.show.episodes[2].id }, data: { airDate: dayDate(today) } });
  inbox = await (await owner.request('/api/notifications?mode=unread')).json();
  assert.equal(inbox.items.filter((item: { id: number }) => item.id === rows[2].id).length, 1);
  assert.equal((await owner.request('/api/notifications', 'PATCH', { ids: [rows[2].id] })).status, 200);
  assert.equal((await owner.request('/api/notifications', 'PATCH', { ids: [rows[2].id] })).status, 200);
});

test('new-series default applies to new entries only, including tracker and wishlist entry points', async () => {
  assert.equal((await owner.request('/api/release-preferences', 'PATCH', { notifyNewShows: true, timeZone: 'Asia/Yekaterinburg' })).status, 200);
  const existing = await quickFixture(); assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: existing.entry.id } })).notifyReleases, false);
  for (const route of ['metadata', 'tracker', 'wishlist']) {
    const show = await prisma.show.create({ data: { name: `New subscribed ${route}`, kind: 'series' } });
    const response = route === 'metadata' ? await owner.request(`/api/user-shows/${show.id}`, 'PATCH', { status: 'planned' }) : route === 'tracker' ? await owner.request(`/api/user-shows/${show.id}`) : await owner.request('/api/wishlist', 'POST', { showId: show.id });
    assert.equal(response.status, 200);
    const entry = await prisma.userShow.findUniqueOrThrow({ where: { userId_showId: { userId: alice.id, showId: show.id } } });
    assert.equal(entry.notifyReleases, true); assert.ok(entry.notifySince);
  }
  assert.equal((await prisma.userShow.findUniqueOrThrow({ where: { id: existing.entry.id } })).notifyReleases, false);
  assert.equal((await owner.request('/api/release-preferences', 'PATCH', { notifyNewShows: false })).status, 200);
});

test('schedule refresh preserves progress, handles unknown and changed dates, caches calls and survives source failure', async () => {
  const today = calendarToday(), f = await quickFixture();
  await prisma.show.update({ where: { id: f.show.id }, data: { tmdbId: 987654 } });
  const old = await prisma.episodeProgress.create({ data: { userShowId: f.entry.id, episodeId: f.show.episodes[0].id, watched: true, watchedAt: new Date('2025-01-02T10:00:00Z') } });
  const show = await prisma.show.findUniqueOrThrow({ where: { id: f.show.id } });
  let calls = 0; const fetcher = async (url: string) => { calls++; assert.match(url, /^https:\/\/api\.themoviedb\.org\/3\/tv\/987654/); return new Response(JSON.stringify(url.includes('/season/') ? { episodes: [{ episode_number: 1, air_date: today, name: 'Episode A' }, { episode_number: 2, air_date: null }] } : { seasons: [{ season_number: 1, episode_count: 2, air_date: addDays(today, -10) }] }), { headers: { 'Content-Type': 'application/json' } }); };
  const range = { from: addDays(today, -7), to: addDays(today, 7) };
  assert.equal((await syncShowSchedule(show, range, { db: prisma, fetcher, apiKey: 'test-only' })).ok, true); assert.equal(calls, 2);
  const updated = await prisma.show.findUniqueOrThrow({ where: { id: show.id } }); assert.equal(scheduleDue(updated, range.from, range.to), false);
  assert.equal((await syncShowSchedule(updated, range, { db: prisma, fetcher, apiKey: 'test-only' })).ok, false); assert.equal(calls, 2);
  assert.deepEqual(await prisma.episodeProgress.findUniqueOrThrow({ where: { id: old.id } }), old);
  assert.equal((await prisma.episode.findUniqueOrThrow({ where: { id: f.show.episodes[0].id } })).airDate?.toISOString().slice(0, 10), today);
  assert.equal((await prisma.episode.findUniqueOrThrow({ where: { id: f.show.episodes[1].id } })).airDate, null);
  assert.equal((await syncShowSchedule(updated, range, { db: prisma, apiKey: 'test-only', now: new Date(Date.now() + 120000), fetcher: async () => new Response('{}', { status: 503 }) })).ok, false);
  assert.equal((await prisma.episode.findUniqueOrThrow({ where: { id: f.show.episodes[0].id } })).airDate?.toISOString().slice(0, 10), today);
  assert.equal((await prisma.show.findUniqueOrThrow({ where: { id: show.id } })).calendarSyncedAt?.toISOString(), updated.calendarSyncedAt?.toISOString());
  assert.equal((await other.request(`/api/calendar/sync?${calendarQuery()}`, 'POST', { showIds: [show.id] })).status, 404);
});

test('notification pagination has no duplicates and never returns another owners inbox', async () => {
  const today = calendarToday(), f = await quickFixture('series', 40, 'watching', 40);
  await prisma.episode.updateMany({ where: { showId: f.show.id }, data: { airDate: dayDate(today) } });
  await prisma.userShow.update({ where: { id: f.entry.id }, data: { notifyReleases: true, notifySince: dayDate(today) } });
  const first = await (await owner.request('/api/notifications')).json();
  assert.equal(first.items.length, 30); assert.ok(first.nextCursor);
  const second = await (await owner.request(`/api/notifications?cursor=${first.nextCursor}`)).json();
  const ids = [...first.items, ...second.items].map((item: { id: number }) => item.id);
  assert.equal(new Set(ids).size, ids.length);
  const own = [...first.items, ...second.items].filter((item: { showId: number }) => item.showId === f.show.id); assert.equal(own.length, 40);
  const foreign = await (await other.request('/api/notifications')).json();
  assert.equal(foreign.items.some((item: { showId: number }) => item.showId === f.show.id), false);
});

async function resetCosmetics(balance = 500) {
  await prisma.popcornEntry.deleteMany({where:{userId:alice.id}});
  await prisma.cosmeticPurchase.deleteMany({ where: { userId: alice.id } });
  await prisma.user.update({ where: { id: alice.id }, data: { popcorn: balance, avatarFrame: 'frame-standard', profileStyle: 'profile-standard' } });
}
const buy = (itemId = 'frame-gold', expectedPrice = 120) => owner.request('/api/cosmetics', 'POST', { action: 'purchase', itemId, expectedPrice });
const equip = (itemId: string) => owner.request('/api/cosmetics', 'POST', { action: 'equip', itemId });

test('cosmetics reject guests, invalid payloads, forged owners and client-supplied prices', async () => {
  await resetCosmetics();
  assert.equal((await guest.request('/api/cosmetics')).status, 401);
  assert.equal((await guest.request('/api/cosmetics', 'POST', { action: 'purchase', itemId: 'frame-gold', expectedPrice: 120 })).status, 401);
  for (const body of [null, [], {}, { action: ['purchase'], itemId: 'frame-standard' }, { action: 'purchase', itemId: 'unknown', expectedPrice: 0 }, { action: 'purchase', itemId: 'frame-gold', expectedPrice: 120, userId: bob.id }, { action: 'purchase', itemId: 'frame-gold', expectedPrice: -10 }]) assert.equal((await owner.request('/api/cosmetics', 'POST', body as object)).status, 400);
  assert.equal((await buy('frame-gold', 0)).status, 409);
  assert.equal((await buy('frame-gold', 1)).status, 409);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).popcorn, 500);
  assert.equal(await prisma.cosmeticPurchase.count({ where: { userId: alice.id } }), 0);
  const response = await owner.request('/api/cosmetics'); assert.equal(response.status, 200); assert.match(response.headers.get('cache-control')!, /no-store/);
  const snapshot = await response.json(); assert.equal(snapshot.user.id, alice.id); assert.equal('passwordHash' in snapshot.user, false);
  const foreign = await fetch(base + '/api/cosmetics', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://untrusted.example', Cookie: [...owner.cookies].map(([key, value]) => `${key}=${value}`).join('; ') }, body: JSON.stringify({ action: 'purchase', itemId: 'frame-gold', expectedPrice: 120 }) });
  assert.equal(foreign.status, 403);
});

test('purchases debit the server price once and do not silently equip the item', async () => {
  await resetCosmetics(250);
  const response = await buy(); assert.equal(response.status, 200); const first = await response.json();
  assert.equal(first.user.popcorn, 130); assert.equal(first.user.avatarFrame, 'frame-standard'); assert.equal(first.purchase.pricePaid, 120);
  const duplicate = await buy(); assert.equal(duplicate.status, 200); assert.equal((await duplicate.json()).alreadyOwned, true);
  assert.equal((await buy('frame-gold', 119)).status, 200, 'already-owned retries never debit even if the quoted price changed');
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).popcorn, 130);
  assert.equal(await prisma.cosmeticPurchase.count({ where: { userId: alice.id, itemId: 'frame-gold' } }), 1);
});

test('parallel repeat purchases are idempotent and different items cannot overdraw a balance', async () => {
  await resetCosmetics(300);
  const repeated = await Promise.all(Array.from({ length: 5 }, () => buy()));
  assert.ok(repeated.every(response => response.status === 200));
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).popcorn, 180);
  assert.equal(await prisma.cosmeticPurchase.count({ where: { userId: alice.id } }), 1);
  await resetCosmetics(150);
  const different = await Promise.all([buy('frame-pink', 80), buy()]);
  assert.equal(different.filter(response => response.status === 200).length, 1); assert.equal(different.filter(response => response.status === 409).length, 1);
  const receipts = await prisma.cosmeticPurchase.findMany({ where: { userId: alice.id } });
  const user = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
  assert.equal(receipts.length, 1); assert.equal(user.popcorn + receipts[0].pricePaid, 150); assert.ok(user.popcorn >= 0);
});

test('failed receipt creation rolls back the balance decrement', async () => {
  await resetCosmetics(400);
  await prisma.cosmeticPurchase.create({ data: { userId: alice.id, itemId: 'test-rollback-anchor', pricePaid: 0 } });
  assert.match(alice.id, /^[a-z0-9]+$/i);
  await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX cosmetic_rollback_test ON "CosmeticPurchase" ("userId") WHERE "userId" = '${alice.id}'`);
  try {
    assert.equal((await buy()).status, 503);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).popcorn, 400);
    assert.equal(await prisma.cosmeticPurchase.count({ where: { userId: alice.id, itemId: 'frame-gold' } }), 0);
  } finally { await prisma.$executeRawUnsafe('DROP INDEX cosmetic_rollback_test'); }
});

test('paid cosmetics require ownership and never read another users collection', async () => {
  await resetCosmetics();
  await prisma.cosmeticPurchase.upsert({ where: { userId_itemId: { userId: bob.id, itemId: 'frame-gold' } }, create: { userId: bob.id, itemId: 'frame-gold', pricePaid: 120 }, update: {} });
  assert.equal((await equip('frame-gold')).status, 403);
  const snapshot = await (await owner.request(`/api/cosmetics?userId=${bob.id}`)).json();
  assert.equal(snapshot.user.id, alice.id); assert.equal(snapshot.purchases.some((purchase: { itemId: string }) => purchase.itemId === 'frame-gold'), false);
  assert.equal((await owner.request('/api/users/me', 'PATCH', { avatarFrame: 'frame-gold', profileStyle: 'profile-wine', popcorn: 999999 })).status, 200);
  const record = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
  assert.equal(record.avatarFrame, 'frame-standard'); assert.equal(record.profileStyle, 'profile-standard'); assert.equal(record.popcorn, 500);
});

test('frame and profile slots are independent and switching to standard restores the saved cover', async () => {
  await resetCosmetics(500);
  await prisma.user.update({ where: { id: alice.id }, data: { bannerUrl: 'https://example.test/old-cover.png' } });
  assert.equal((await buy()).status, 200); assert.equal((await buy('profile-wine', 140)).status, 200);
  assert.equal((await equip('frame-gold')).status, 200); assert.equal((await equip('profile-wine')).status, 200);
  let record = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
  assert.equal(record.avatarFrame, 'frame-gold'); assert.equal(record.profileStyle, 'profile-wine'); assert.equal(record.bannerUrl, 'https://example.test/old-cover.png');
  assert.equal((await equip('profile-standard')).status, 200);
  record = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
  assert.equal(record.profileStyle, 'profile-standard'); assert.equal(record.avatarFrame, 'frame-gold'); assert.equal(record.bannerUrl, 'https://example.test/old-cover.png'); assert.equal(record.popcorn, 240);
  assert.equal((await equip('frame-standard')).status, 200); assert.equal(await prisma.cosmeticPurchase.count({ where: { userId: alice.id } }), 2);
});

test('public profiles and new comments show the selected frame without exposing receipts or balance', async () => {
  await resetCosmetics(); assert.equal((await buy()).status, 200); assert.equal((await equip('frame-gold')).status, 200);
  const profile = await (await guest.request(`/api/users/${alice.username}`)).json();
  assert.equal(profile.user.avatarFrame, 'frame-gold'); assert.equal('cosmeticPurchases' in profile.user, false); assert.equal('popcorn' in profile.user, false);
  const response = await owner.request(`/api/shows/${showId}/comments`, 'POST', { text: 'Cosmetics comment fixture' });
  assert.equal(response.status, 201); assert.equal((await response.json()).user.avatarFrame, 'frame-gold');
  const comments = await (await guest.request(`/api/shows/${showId}/comments`)).json();
  assert.equal(comments.find((comment: { text: string }) => comment.text === 'Cosmetics comment fixture').user.avatarFrame, 'frame-gold');
  const csrf = await (await owner.request('/api/auth/csrf')).json();
  const session = await (await owner.request('/api/auth/session', 'POST', { csrfToken: csrf.csrfToken, data: { user: { id: bob.id, avatarFrame: 'frame-stars' } } })).json();
  assert.equal(session.user.id, alice.id); assert.equal(session.user.avatarFrame, 'frame-gold');
});

test('daily rewards remain single-use under concurrent claims and purchases', async () => {
  await resetCosmetics(75); await prisma.user.update({ where: { id: alice.id }, data: { lastDailyClaim: null, dailyStreak: 0 } });
  const responses = await Promise.all([...Array.from({ length: 5 }, () => owner.request('/api/popcorn', 'POST', { action: 'claim-daily' })), buy('frame-pink', 80)]);
  assert.equal(responses.slice(0, 5).filter(response => response.status === 200).length, 1);
  assert.ok(responses.slice(0, 5).filter(response => response.status !== 200).every(response => response.status === 409));
  const purchased = responses[5].status === 200;
  assert.ok([200, 409].includes(responses[5].status));
  const user = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
  assert.equal(user.popcorn, 85 - (purchased ? 80 : 0)); assert.equal(user.dailyStreak, 1);
  assert.equal(nextDailyStreak(new Date('2026-10-25T01:00:00Z'), 3, new Date('2026-10-27T00:05:00Z')), 1);
  assert.equal(nextDailyStreak(new Date('2026-10-26T23:55:00Z'), 3, new Date('2026-10-27T00:05:00Z')), 4);
});

test('quiz attempt settlement cannot be replayed concurrently or exceed the daily reward cap', async () => {
  await prisma.user.update({ where: { id: alice.id }, data: { popcorn: 0, lastQuizDate: null, quizAttemptsToday: 0 } });
  const original = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
  const results = await Promise.all(Array.from({ length: 5 }, () => recordQuizAttempt(original, true, new Date(), prisma)));
  assert.equal(results.filter(Boolean).length, 1);
  for (let i = 0; i < 12; i++) {
    const current = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
    await recordQuizAttempt(current, true, new Date(), prisma);
  }
  const user = await prisma.user.findUniqueOrThrow({ where: { id: alice.id } });
  assert.equal(user.quizAttemptsToday, 10); assert.equal(user.popcorn, 50);
  assert.equal((await owner.request('/api/popcorn', 'POST', { action: 'submit-quiz', targetId: '../account' })).status, 400);
});

test('invalid sessions and sessions of deleted users never fall back to an existing account', async () => {
  const invalid = new Client(); invalid.cookies.set('authjs.session-token', 'invalid-session');
  assert.equal((await invalid.request('/api/users/me')).status, 401);
  // Keep the shared bob fixture alive for later ownership tests.
  const deleted = await prisma.user.create({ data: { email: 'deleted-session@example.test', username: 'deleted_session', passwordHash: await bcrypt.hash(password, 10) } });
  const deletedClient = new Client();
  await deletedClient.login(deleted);
  await prisma.user.delete({ where: { id: deleted.id } });
  assert.equal((await deletedClient.request('/api/users/me')).status, 401);
  assert.equal((await deletedClient.request('/api/shows')).status, 401);
});

test('TMDB round generation uses authorization, deduplicates movies and hides the new answer', async () => {
  const originalFetch = globalThis.fetch;
  const oldKey = process.env.TMDB_API_KEY;
  const oldToken = process.env.TMDB_READ_ACCESS_TOKEN;
  process.env.TMDB_API_KEY = '';
  process.env.TMDB_READ_ACCESS_TOKEN = 'eyJ.test-fixture-only';
  const calls: RequestInit[] = [];
  globalThis.fetch = async (_input, options) => {
    calls.push(options || {});
    return Response.json({ results: [
      { id: 101, title: 'Первый фильм', poster_path: '/one.jpg', vote_average: 5, release_date: '2000-01-01' },
      { id: 102, title: 'Второй фильм', poster_path: '/two.jpg', vote_average: 9, release_date: '2010-01-01' },
    ] });
  };
  try {
    const generated = await createDuel(new Date().toISOString().slice(0, 10), 2, 1);
    assert.equal(calls.length, 2);
    assert.equal((calls[0].headers as Record<string, string>).Authorization, 'Bearer eyJ.test-fixture-only');
    assert.notEqual(generated.leftMovie.id, generated.rightMovie.id);
    assert.equal(generated.round, 2); assert.equal(generated.bank, 1);
    assert.equal('year' in publicDuel(generated, 0).rightMovie, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.TMDB_API_KEY; else process.env.TMDB_API_KEY = oldKey;
    if (oldToken === undefined) delete process.env.TMDB_READ_ACCESS_TOKEN; else process.env.TMDB_READ_ACCESS_TOKEN = oldToken;
  }
});

test('database failures return retryable errors rather than treating a signed-in user as a guest', async () => {
  // Only this suite's isolated temporary schema is affected.
  await prisma.$executeRawUnsafe('ALTER TABLE "User" RENAME TO "User_temporarily_unavailable"');
  try {
    for (const path of ['/api/user-shows?status=library', '/api/popcorn', `/api/users/${alice.username}`]) {
      const response = await owner.request(path);
      assert.equal(response.status, 503, path);
      assert.match(response.headers.get('cache-control') || '', /no-store/);
    }
  } finally {
    await prisma.$executeRawUnsafe('ALTER TABLE "User_temporarily_unavailable" RENAME TO "User"');
  }
  assert.equal((await owner.request('/api/popcorn')).status, 200);
  assert.equal((await owner.request('/api/user-shows?status=library')).status, 200);
});

test('password changes verify the current secret, reject forged owners and serialize concurrent replacements', async () => {
  const account = await prisma.user.create({ data: { username: `password_${randomBytes(5).toString('hex')}`, email: `${randomUUID()}@example.test`, passwordHash: await bcrypt.hash(password, 10) } });
  const client = new Client(); await client.login(account);
  const endpoint = '/api/users/me/password';
  const first = randomBytes(20).toString('hex'), second = randomBytes(20).toString('hex');
  assert.equal((await guest.request(endpoint, 'POST', { currentPassword: password, newPassword: first })).status, 401);
  for (const body of [[], { currentPassword: password, newPassword: first, userId: alice.id }, { currentPassword: password, newPassword: 'short' }, { currentPassword: password, newPassword: 'я'.repeat(37) }])
    assert.equal((await client.request(endpoint, 'POST', body)).status, 400);
  assert.equal((await client.request(endpoint, 'POST', { currentPassword: 'wrong-password', newPassword: first })).status, 400);
  assert.equal((await client.request(endpoint, 'POST', { currentPassword: password, newPassword: password })).status, 400);
  const cookie = [...client.cookies].map(([key, value]) => `${key}=${value}`).join('; ');
  assert.equal((await fetch(base + endpoint, { method: 'POST', headers: { cookie, origin: 'https://other.example', 'content-type': 'application/json' }, body: JSON.stringify({ currentPassword: password, newPassword: first }) })).status, 403);
  const results = await Promise.all([first, second].map(newPassword => client.request(endpoint, 'POST', { currentPassword: password, newPassword })));
  assert.equal(results.filter(response => response.status === 200).length, 1);
  assert.ok(results.every(response => [200, 400, 409].includes(response.status)));
  const saved = await prisma.user.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(await bcrypt.compare(password, saved.passwordHash!), false);
  const replacement = await bcrypt.compare(first, saved.passwordHash!) ? first : second;
  assert.equal(await bcrypt.compare(replacement, saved.passwordHash!), true);
  assert.equal(await bcrypt.compare(password, (await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).passwordHash!), true);
  for (const [candidate, expected] of [[password, false], [replacement, true]] as const) {
    const login = new Client();
    const csrf = await (await login.request('/api/auth/csrf')).json();
    await login.request('/api/auth/callback/credentials', 'POST', new URLSearchParams({ csrfToken: csrf.csrfToken, email: account.email, password: candidate, callbackUrl: base }));
    const session = await (await login.request('/api/auth/session')).json();
    assert.equal(session?.user?.id === account.id, expected);
  }
});

test('repeated wrong current passwords are limited without changing the stored password', async () => {
  const account = await prisma.user.create({ data: { username: `limited_${randomBytes(5).toString('hex')}`, email: `${randomUUID()}@example.test`, passwordHash: await bcrypt.hash(password, 10) } });
  const client = new Client(); await client.login(account);
  for (let i = 0; i < 5; i++) assert.equal((await client.request('/api/users/me/password', 'POST', { currentPassword: 'wrong-password', newPassword: 'new-test-password' })).status, 400);
  const response = await client.request('/api/users/me/password', 'POST', { currentPassword: password, newPassword: 'new-test-password' });
  assert.equal(response.status, 429); assert.ok(Number(response.headers.get('retry-after')) > 0);
  assert.equal(await bcrypt.compare(password, (await prisma.user.findUniqueOrThrow({ where: { id: account.id } })).passwordHash!), true);
});

async function featureAccount() {
  const record = await prisma.user.create({
    data: {
      username: `features_${randomBytes(5).toString("hex")}`,
      email: `${randomUUID()}@example.test`,
      passwordHash: await bcrypt.hash(password, 10),
    },
  });
  const client = new Client();
  await client.login(record);
  return { record, client };
}
test("personal notes are private, limited and never change progress or viewing order", async () => {
  const { record, client } = await featureAccount();
  const f = await fixture("series", 2, record.id);
  const path = `/api/user-shows/${f.show.id}/note`;
  const before = await prisma.userShow.findUniqueOrThrow({
    where: { id: f.entry.id },
  });
  assert.equal((await guest.request(path)).status, 401);
  assert.equal(
    (await owner.request(path, "PUT", { text: " чужая " })).status,
    404,
  );
  assert.equal(
    (
      await client.request(path, "PUT", {
        text: "секретная заметка",
        userId: alice.id,
      })
    ).status,
    400,
  );
  assert.equal(
    (await client.request(path, "PUT", { text: "x".repeat(2001) })).status,
    400,
  );
  assert.equal(
    (await client.request(path, "PUT", { text: "секретная заметка" })).status,
    200,
  );
  assert.equal(
    (await (await client.request(path)).json()).text,
    "секретная заметка",
  );
  assert.deepEqual(
    await prisma.userShow.findUniqueOrThrow({ where: { id: f.entry.id } }),
    before,
  );
  const library = await (
    await client.request("/api/user-shows?status=library")
  ).json();
  assert.equal(library[0].hasNote, true);
  const publicProfile = await (
    await guest.request(`/api/users/${record.username}`)
  ).text();
  assert.equal(publicProfile.includes("секретная заметка"), false);
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    0,
  );
});

test("continue watching is owner-scoped, read-only and excludes completed or dropped titles", async () => {
  const { record, client } = await featureAccount();
  const watching = await fixture("series", 3, record.id);
  const dropped = await fixture("series", 1, record.id);
  const completed = await fixture("movie", 1, record.id);
  await prisma.userShow.update({
    where: { id: dropped.entry.id },
    data: { status: "dropped" },
  });
  await prisma.userShow.update({
    where: { id: completed.entry.id },
    data: { status: "completed" },
  });
  await prisma.episodeProgress.create({
    data: {
      userShowId: watching.entry.id,
      episodeId: watching.show.episodes[0].id,
      watched: true,
      watchedAt: new Date(),
    },
  });
  await prisma.episodeProgress.create({
    data: {
      userShowId: watching.entry.id,
      episodeId: watching.show.episodes[1].id,
      stoppedAt: "18:42",
    },
  });
  assert.equal((await guest.request("/api/continue-watching")).status, 401);
  const before = await prisma.episodeProgress.count({
    where: { userShowId: watching.entry.id },
  });
  const response = await client.request("/api/continue-watching");
  assert.equal(response.status, 200);
  const rows = await response.json();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].showId, watching.show.id);
  assert.equal(rows[0].stoppedAt, "18:42");
  assert.equal(rows[0].next.episode, 2);
  assert.equal(rows[0].watched, 1);
  assert.equal(
    await prisma.episodeProgress.count({
      where: { userShowId: watching.entry.id },
    }),
    before,
  );
});

function importBackup(tmdbId: number) {
  return {
    meta: { version: 2, generator: "EpisyHub" },
    user: { popcorn: 999999 },
    userShows: [
      {
        show: {
          id: 777,
          name: "Backup fixture",
          kind: "series",
          tmdbId,
          genres: [],
          runtime: 45,
        },
        status: "planned",
        note: "Приватная импортированная заметка",
        settings: { totalSeasons: 1, totalEpisodes: 2, isFavorite: true },
        episodes: [
          { season: 1, episode: 1 },
          { season: 1, episode: 2 },
        ],
        ratings: [
          { season: null, episode: null, score: 8 },
          { season: 1, episode: 1, score: 9 },
        ],
        progress: [
          {
            season: 1,
            episode: 1,
            watched: true,
            stoppedAt: null,
            watchedAt: "2024-01-01T10:00:00Z",
          },
          {
            season: 1,
            episode: 2,
            watched: false,
            stoppedAt: "12:34",
            watchedAt: null,
          },
        ],
      },
    ],
    collections: [{ name: "Из бэкапа", items: [{ showId: 777 }] }],
    comments: [{ text: "Не публиковать" }],
  };
}
test("import preview writes no library data, commits once and preserves existing data on repeats", async () => {
  const { record, client } = await featureAccount();
  const raw = importBackup(800000000 + Math.floor(Math.random() * 100000));
  await seedImportCatalog(raw);
  const path = "/api/library-import";
  assert.equal(
    (await guest.request(path, "POST", { action: "preview", backup: raw }))
      .status,
    401,
  );
  const preview = await (
    await client.request(path, "POST", { action: "preview", backup: raw })
  ).json();
  assert.equal(preview.rows[0].state, "new");
  assert.equal(
    await prisma.userShow.count({ where: { userId: record.id } }),
    0,
  );
  assert.equal(
    (
      await owner.request(path, "POST", {
        action: "commit",
        jobId: preview.jobId,
        cursor: 0,
      })
    ).status,
    404,
  );
  const responses = await Promise.all([
    client.request(path, "POST", {
      action: "commit",
      jobId: preview.jobId,
      cursor: 0,
    }),
    client.request(path, "POST", {
      action: "commit",
      jobId: preview.jobId,
      cursor: 0,
    }),
  ]);
  assert.ok(responses.every((r) => r.status === 200));
  const entry = await prisma.userShow.findFirstOrThrow({
    where: { userId: record.id },
    include: { progress: true, ratings: true },
  });
  assert.equal(entry.status, "planned");
  assert.equal(entry.progress.length, 2);
  assert.equal(entry.ratings.length, 2);
  assert.equal(entry.progress.find((p) => !p.watched)?.stoppedAt, "12:34");
  assert.equal(
    (
      await prisma.personalNote.findUniqueOrThrow({
        where: { userId_showId: { userId: record.id, showId: entry.showId } },
      })
    ).text,
    raw.userShows[0].note,
  );
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    0,
  );
  assert.equal(await prisma.comment.count({ where: { userId: record.id } }), 0);
  assert.equal(
    await prisma.collection.count({ where: { userId: record.id } }),
    1,
  );
  const again = await (
    await client.request(path, "POST", { action: "preview", backup: raw })
  ).json();
  assert.equal(again.completed, true);
  assert.equal(again.jobId, preview.jobId);
  assert.equal(((await prisma.libraryImportJob.findUniqueOrThrow({where:{id:preview.jobId}})).payload as {rows:unknown[]}).rows.length,0);
  const second = structuredClone(raw);
  second.userShows[0].note = "Не перезаписывать";
  const next = await (
    await client.request(path, "POST", { action: "preview", backup: second })
  ).json();
  assert.equal(next.rows[0].state, "skip");
  await client.request(path, "POST", {
    action: "commit",
    jobId: next.jobId,
    cursor: 0,
  });
  assert.equal(
    (
      await prisma.personalNote.findUniqueOrThrow({
        where: { userId_showId: { userId: record.id, showId: entry.showId } },
      })
    ).text,
    raw.userShows[0].note,
  );
  const exported = await (await client.request("/api/export")).json();
  assert.equal(exported.meta.version, 2);
  assert.equal(exported.userShows[0].status, "planned");
  assert.equal(exported.userShows[0].note, raw.userShows[0].note);
  assert.equal(
    exported.userShows[0].ratings.find(
      (r: { episode: number | null }) => r.episode === 1,
    ).score,
    9,
  );
  // Re-marking imported watches cannot award retrospective currency.
  const episode = entry.progress.find((p) => p.watched)!;
  await client.request(`/api/user-shows/${entry.showId}`, "POST", {
    episodeId: episode.episodeId,
    watched: false,
  });
  await client.request(`/api/user-shows/${entry.showId}`, "POST", {
    episodeId: episode.episodeId,
    watched: true,
  });
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    0,
  );
});

test("old backups require an explicit missing status and invalid import files are rejected", async () => {
  const { client } = await featureAccount();
  const raw = importBackup(801000000 + Math.floor(Math.random() * 100000));
  const legacy = {
    ...raw,
    meta: { version: 1, generator: "EpisyHub" },
    userShows: raw.userShows.map((t) => ({
      ...t,
      ratings: [{ episodeId: null, score: 8 }],
      settings: { ...t.settings, isCompleted: false },
    })),
  };
  await seedImportCatalog(raw);
  const missing = await (
    await client.request("/api/library-import", "POST", {
      action: "preview",
      backup: legacy,
    })
  ).json();
  assert.equal(missing.rows[0].state, "attention");
  const explicit = await (
    await client.request("/api/library-import", "POST", {
      action: "preview",
      backup: legacy,
      legacyStatus: "planned",
    })
  ).json();
  assert.equal(explicit.rows[0].state, "new");
  assert.ok(explicit.warnings.length > 0);
  const invalid = structuredClone(raw);
  invalid.userShows[0].ratings[0].score = 999;
  assert.equal(
    (
      await client.request("/api/library-import", "POST", {
        action: "preview",
        backup: invalid,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await client.request("/api/library-import", "POST", {
        action: "preview",
        backup: { meta: { version: 200 } },
      })
    ).status,
    400,
  );
});

test("activity awards survive removal and re-addition, respect the daily cap and fund tasks once", async () => {
  const { record, client } = await featureAccount();
  const f = await fixture("series", 25, record.id);
  assert.equal(
    (
      await client.request(`/api/user-shows/${f.show.id}`, "POST", {
        seasonNumber: 1,
        markSeasonWatched: true,
      })
    ).status,
    200,
  );
  let wallet = await (await client.request("/api/popcorn")).json();
  assert.equal(wallet.popcorn, 60);
  assert.equal(wallet.activityEarned, 60);
  assert.equal(
    wallet.tasks.find((t: { id: string }) => t.id === "episodes").count,
    2,
  );
  const outcomes = await Promise.all(
    Array.from({ length: 3 }, () =>
      client.request("/api/popcorn", "POST", {
        action: "claim-task",
        taskId: "episodes",
      }),
    ),
  );
  assert.ok(outcomes.every((r) => r.status === 200));
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    70,
  );
  await prisma.userShow.delete({ where: { id: f.entry.id } });
  await client.request("/api/user-shows", "POST", {
    showId: f.show.id,
    status: "watching",
  });
  await client.request(`/api/user-shows/${f.show.id}`, "POST", {
    seasonNumber: 1,
    markSeasonWatched: true,
  });
  wallet = await (await client.request("/api/popcorn")).json();
  assert.equal(wallet.popcorn, 70);
  assert.equal(
    await prisma.popcornEntry.count({
      where: { userId: record.id, category: "activity" },
    }),
    25,
  );
  assert.equal(
    (
      await client.request("/api/popcorn", "POST", {
        action: "claim-task",
        taskId: "ratings",
      })
    ).status,
    409,
  );
  const history = await (await client.request("/api/popcorn-history")).json();
  assert.ok(history.items.length > 0);
  assert.ok(
    history.items.some(
      (v: { reason: string; amount: number }) =>
        v.reason === "Просмотреть 2 серии" && v.amount === 10,
    ),
  );
});

test("server quiz rounds hide the answer, settle once and keep paying beyond the former game cap", async () => {
  const { record, client } = await featureAccount();
  await prisma.popcornEntry.create({
    data: {
      userId: record.id,
      eventKey: "prior-game",
      category: "game",
      amount: 58,
      reason: "fixture",
      day: new Date(new Date().toISOString().slice(0, 10)),
    },
  });
  await prisma.user.update({ where: { id: record.id }, data: { popcorn: 58 } });
  const round = await prisma.popcornQuizRound.create({
    data: {
      userId: record.id,
      data: {
        targetId: 99,
        correctTitle: "Верный фильм",
        options: [
          "Верный фильм",
          "Другой фильм",
          "Третий фильм",
          "Четвёртый фильм",
        ],
        backdropUrl: "https://image.tmdb.org/t/p/original/test.jpg",
      },
    },
  });
  const question = await (
    await client.request("/api/popcorn?action=get-quiz")
  ).json();
  assert.equal(question.roundId, round.id);
  assert.equal("targetId" in question, false);
  assert.equal("correctTitle" in question, false);
  assert.equal(
    (
      await owner.request("/api/popcorn", "POST", {
        action: "submit-quiz",
        roundId: round.id,
        selectedTitle: "Верный фильм",
      })
    ).status,
    404,
  );
  const results = await Promise.all(
    Array.from({ length: 3 }, () =>
      client.request("/api/popcorn", "POST", {
        action: "submit-quiz",
        roundId: round.id,
        selectedTitle: "Верный фильм",
      }),
    ),
  );
  assert.ok(results.every((r) => r.status === 200));
  const answers = await Promise.all(results.map((r) => r.json()));
  assert.equal(
    answers.reduce((s, v) => s + v.reward, 0),
    1,
  );
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    59,
  );
  assert.equal(
    (
      await client.request("/api/popcorn", "POST", {
        action: "submit-quiz",
        targetId: 99,
        selectedTitle: "Верный фильм",
      })
    ).status,
    400,
  );
  const next = await prisma.popcornQuizRound.create({
    data: {
      userId: record.id,
      data: {
        targetId: 100,
        correctTitle: "Верный фильм",
        options: ["Верный фильм", "Другой фильм"],
        backdropUrl: "/test.jpg",
      },
    },
  });
  const practice = await (
    await client.request("/api/popcorn", "POST", {
      action: "submit-quiz",
      roundId: next.id,
      selectedTitle: "Верный фильм",
    })
  ).json();
  assert.equal(practice.isCorrect, true);
  assert.equal(practice.reward, 1);
  assert.equal(
    await prisma.popcornEntry.count({
      where: { userId: record.id, category: "game-event" },
    }),
    2,
  );
});

async function fixture(kind: string, episodes: number, userId: string) {
  const show = await prisma.show.create({
    data: {
      name: "Feature fixture " + randomBytes(3).toString("hex"),
      kind,
      countries: [],
      studios: [],
      genres: [],
      creators: [],
      episodes: {
        create: Array.from({ length: episodes }, (_, i) => ({
          season: 1,
          episode: i + 1,
        })),
      },
    },
    include: { episodes: { orderBy: { episode: "asc" } } },
  });
  const entry = await prisma.userShow.create({
    data: {
      userId,
      showId: show.id,
      kind,
      status: "watching",
      totalEpisodes: episodes,
    },
  });
  return { show, entry };
}

test("import batches resume by cursor and an old retry never consumes the next batch", async () => {
  const { record, client } = await featureAccount();
  const raw = importBackup(820000000 + Math.floor(Math.random() * 100000));
  raw.userShows = Array.from({ length: 6 }, (_, i) => ({
    ...structuredClone(raw.userShows[0]),
    show: {
      ...raw.userShows[0].show,
      id: 100 + i,
      tmdbId: raw.userShows[0].show.tmdbId + i,
      name: `Batch ${i}`,
    },
  }));
  raw.collections = [];
  await seedImportCatalog(raw);
  const preview = await (
    await client.request("/api/library-import", "POST", {
      action: "preview",
      backup: raw,
    })
  ).json();
  const first = await (
    await client.request("/api/library-import", "POST", {
      action: "commit",
      jobId: preview.jobId,
      cursor: 0,
    })
  ).json();
  assert.equal(first.cursor, 5);
  assert.equal(first.completed, false);
  const repeated = await (
    await client.request("/api/library-import", "POST", {
      action: "commit",
      jobId: preview.jobId,
      cursor: 0,
    })
  ).json();
  assert.equal(repeated.cursor, 5);
  assert.equal(
    await prisma.userShow.count({ where: { userId: record.id } }),
    5,
  );
  const final = await (
    await client.request("/api/library-import", "POST", {
      action: "commit",
      jobId: preview.jobId,
      cursor: 5,
    })
  ).json();
  assert.equal(final.completed, true);
  assert.equal(final.result.added, 6);
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    0,
  );
});

test("different games pay full rewards concurrently beyond fifty popcorn", async () => {
  const { record, client } = await featureAccount();
  const game = state(2, "answered", 30);
  await prisma.user.update({
    where: { id: record.id },
    data: {
      popcorn: 48,
      higherLowerState: game,
      higherLowerAttempts: 0,
      higherLowerCompleted: false,
      lastHigherLowerDate: new Date(),
    },
  });
  await prisma.popcornEntry.create({
    data: {
      userId: record.id,
      eventKey: "earlier-game",
      category: "game",
      amount: 48,
      reason: "fixture",
      day: new Date(new Date().toISOString().slice(0, 10)),
    },
  });
  const round = await prisma.popcornQuizRound.create({
    data: {
      userId: record.id,
      data: {
        targetId: 99,
        correctTitle: "Правильный",
        options: ["Правильный", "Другой"],
        backdropUrl: "/test.jpg",
      },
    },
  });
  const responses = await Promise.all([
    client.request("/api/popcorn", "POST", {
      action: "submit-quiz",
      roundId: round.id,
      selectedTitle: "Правильный",
    }),
    client.request("/api/higher-lower", "POST", {
      action: "cashout",
      roundId: game.id,
    }),
  ]);
  assert.ok(responses.every((r) => r.status === 200));
  const results = await Promise.all(responses.map((r) => r.json()));
  assert.equal(
    results.reduce((sum, v) => sum + v.reward, 0),
    31,
  );
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    79,
  );
});

function receivedToken(email:string){const mail=mailRequests.findLast(m=>m.message.recipients[0].email===email);assert.ok(mail);const link=mail.message.body.plaintext.match(/https?:\/\/\S+/)?.[0];assert.ok(link);return new URLSearchParams(new URL(link).hash.slice(1)).get("token")!;}
async function pendingAccount(){await prisma.authRateLimit.deleteMany({});const username="pending_"+randomBytes(4).toString("hex"),email=username+"@example.test";const body={username,email,password,name:"Киноман",confirmPassword:password,consent:true};const response=await guest.request("/api/register","POST",body);assert.equal(response.status,202);return {body,email,username,token:receivedToken(email)};}
test("new accounts require mailbox confirmation and receive the welcome award only once", async()=>{
 const account=await pendingAccount();
 assert.equal(await prisma.user.count({where:{email:account.email}}),0);
 const pending=await prisma.pendingRegistration.findUniqueOrThrow({where:{email:account.email}});assert.notEqual(pending.tokenHash,account.token);assert.equal(pending.tokenHash.length,64);
 const client=new Client();const csrf=await (await client.request('/api/auth/csrf')).json();await client.request('/api/auth/callback/credentials','POST',new URLSearchParams({csrfToken:csrf.csrfToken,email:account.email,password,callbackUrl:base}));assert.equal((await (await client.request('/api/auth/session')).json())?.user,undefined);
 const results=await Promise.all([guest.request('/api/email-verification/confirm','POST',{token:account.token}),guest.request('/api/email-verification/confirm','POST',{token:account.token})]);assert.equal(results.filter(r=>r.status===200).length,1);
 const user=await prisma.user.findUniqueOrThrow({where:{email:account.email}});assert.ok(user.emailVerified);assert.equal(user.popcorn,100);assert.equal(await prisma.popcornEntry.count({where:{userId:user.id,eventKey:'welcome'}}),1);assert.equal(await prisma.pendingRegistration.count({where:{email:account.email}}),0);
 await client.login(user);assert.equal((await guest.request('/api/register','POST',account.body)).status,409);
});
test("verification rejects expired and malformed tokens and cross-origin writes",async()=>{
 const account=await pendingAccount();await prisma.pendingRegistration.update({where:{email:account.email},data:{expiresAt:new Date(Date.now()-1000)}});
 assert.equal((await guest.request('/api/email-verification/confirm','POST',{token:account.token})).status,400);
 assert.equal((await guest.request('/api/email-verification/confirm','POST',{token:'invalid'})).status,400);
 const cross=await fetch(base+'/api/email-verification/confirm',{method:'POST',headers:{Origin:'https://other.example','Content-Type':'application/json'},body:JSON.stringify({token:account.token})});assert.equal(cross.status,403);assert.equal(await prisma.user.count({where:{email:account.email}}),0);
});
test("resending rotates the token, enforces a cooldown and never replaces the password",async()=>{
 const account=await pendingAccount();const before=await prisma.pendingRegistration.findUniqueOrThrow({where:{email:account.email}});const initial=mailRequests.length;
 await guest.request('/api/email-verification/request','POST',{email:account.email});assert.equal(mailRequests.length,initial);
 await prisma.pendingRegistration.update({where:{email:account.email},data:{sentAt:new Date(Date.now()-61000)}});
 const responses=await Promise.all([guest.request('/api/email-verification/request','POST',{email:account.email}),guest.request('/api/email-verification/request','POST',{email:account.email})]);assert.ok(responses.every(r=>r.status===200));assert.equal(mailRequests.length,initial+1);
 const after=await prisma.pendingRegistration.findUniqueOrThrow({where:{email:account.email}});assert.equal(after.passwordHash,before.passwordHash);assert.notEqual(after.tokenHash,before.tokenHash);
 assert.equal((await guest.request('/api/email-verification/confirm','POST',{token:account.token})).status,400);assert.equal((await guest.request('/api/email-verification/confirm','POST',{token:receivedToken(account.email)})).status,200);
 const unknown=await guest.request('/api/email-verification/request','POST',{email:'absent@example.test'});assert.equal(unknown.status,200);
});
test("mail failures are recoverable and failed resends preserve the previous valid link",async()=>{
 await prisma.authRateLimit.deleteMany({});const username='mailfail_'+randomBytes(3).toString('hex'),email=username+'@example.test';
 mailFails=true;let failed;try{failed=await guest.request('/api/register','POST',{username,email,password,name:'Киноман',confirmPassword:password,consent:true});}finally{mailFails=false;}
 assert.equal(failed.status,503);assert.equal((await failed.json()).verificationRequired,true);assert.equal(await prisma.user.count({where:{email}}),0);
 assert.equal((await guest.request('/api/email-verification/request','POST',{email})).status,200);const token=receivedToken(email);
 await prisma.pendingRegistration.update({where:{email},data:{sentAt:new Date(Date.now()-61000)}});
 mailFails=true;try{assert.equal((await guest.request('/api/email-verification/request','POST',{email})).status,503);}finally{mailFails=false;}
 assert.equal((await guest.request('/api/email-verification/confirm','POST',{token})).status,200);
});
test("email resend rate limits persist in the database",async()=>{
 await prisma.authRateLimit.deleteMany({});for(let i=0;i<5;i++)assert.equal((await guest.request('/api/email-verification/request','POST',{email:'rate-fixture@example.test'})).status,200);assert.equal((await guest.request('/api/email-verification/request','POST',{email:'rate-fixture@example.test'})).status,429);
});

test("practice games cannot create a payout even from a forged winning bank", async () => {
  const { record, client } = await featureAccount();
  const game = { ...state(5, "question", 9999), practice: true };
  await prisma.user.update({
    where: { id: record.id },
    data: {
      higherLowerState: game,
      higherLowerAttempts: 5,
      higherLowerCompleted: false,
      lastHigherLowerDate: new Date(),
    },
  });
  const response = await client.request("/api/higher-lower", "POST", {
    action: "answer",
    roundId: game.id,
    choice: "higher",
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.reward, 0);
  assert.equal(result.practice, true);
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    0,
  );
  const reloaded = await (await client.request("/api/higher-lower")).json();
  assert.equal(reloaded.reward, 0);
  assert.equal(reloaded.practiceAvailable, true);
});

test("wallet cutover reconciliation records old deployment changes without creating or losing currency", async () => {
  const { record, client } = await featureAccount();
  await prisma.popcornEntry.create({
    data: {
      userId: record.id,
      eventKey: "opening",
      category: "opening",
      amount: 40,
      reason: "fixture",
      day: new Date(new Date().toISOString().slice(0, 10)),
    },
  });
  await prisma.user.update({ where: { id: record.id }, data: { popcorn: 75 } });
  const response = await client.request("/api/popcorn", "POST", {
    action: "claim-daily",
  });
  assert.equal(response.status, 200);
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    85,
  );
  assert.equal(
    (
      await prisma.popcornEntry.aggregate({
        where: { userId: record.id },
        _sum: { amount: true },
      })
    )._sum.amount,
    85,
  );
  assert.equal(
    await prisma.popcornEntry.count({
      where: { userId: record.id, category: "adjustment" },
    }),
    1,
  );
});

test("parallel public reviews pay once and deletion never resets the award", async () => {
  const { record, client } = await featureAccount();
  const f = await fixture("movie", 1, record.id);
  const path = `/api/shows/${f.show.id}/comments`;
  const responses = await Promise.all([
    client.request(path, "POST", { text: "Отзыв ".repeat(30) }),
    client.request(path, "POST", { text: "Другой отзыв ".repeat(20) }),
  ]);
  assert.ok(responses.every((r) => r.status === 201));
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    10,
  );
  await prisma.comment.deleteMany({ where: { userId: record.id } });
  assert.equal(
    (await client.request(path, "POST", { text: "Новый отзыв ".repeat(20) }))
      .status,
    201,
  );
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    10,
  );
  assert.equal(
    await prisma.popcornEntry.count({
      where: { userId: record.id, eventKey: { startsWith: "review:" } },
    }),
    1,
  );
});

async function seedImportCatalog(raw: ReturnType<typeof importBackup>) {
  for (const title of raw.userShows)
    await prisma.show.create({
      data: {
        name: title.show.name,
        kind: title.show.kind,
        tmdbId: title.show.tmdbId,
        countries: [],
        studios: [],
        genres: [],
        creators: [],
        episodes: {
          create: title.episodes.map((e) => ({
            season: e.season,
            episode: e.episode,
          })),
        },
      },
    });
}

test("new shared catalog metadata and episode coordinates must be verified against TMDB", async () => {
  const { verifiedImportCatalog } = await import("../src/lib/import-catalog");
  const old = process.env.TMDB_API_KEY;
  process.env.TMDB_API_KEY = "fixture-only";
  const input = {
    kind: "series" as const,
    tmdbId: 42,
    episodes: [
      { season: 1, episode: 1, name: "Поддельное имя", airDate: null },
    ],
  };
  const source: typeof fetch = async () =>
    Response.json({
      id: 42,
      name: "Подтверждённое название",
      original_name: "Canonical title",
      poster_path: "/poster.jpg",
      seasons: [{ season_number: 1, episode_count: 2 }],
      genres: [{ name: "Драма" }],
      first_air_date: "2020-01-01",
      episode_run_time: [45],
    });
  try {
    const actual = await verifiedImportCatalog(input, source);
    assert.equal(actual.name, "Подтверждённое название");
    assert.equal(actual.runtime, 45);
    await assert.rejects(
      () =>
        verifiedImportCatalog(
          { ...input, episodes: [{ ...input.episodes[0], episode: 99 }] },
          source,
        ),
      /серии/,
    );
  } finally {
    if (old === undefined) delete process.env.TMDB_API_KEY;
    else process.env.TMDB_API_KEY = old;
  }
});

test("an unavailable catalog source never lets a backup publish an unverified TMDB card", async () => {
  const { record, client } = await featureAccount();
  const raw = importBackup(850000000 + Math.floor(Math.random() * 100000));
  const preview = await (
    await client.request("/api/library-import", "POST", {
      action: "preview",
      backup: raw,
    })
  ).json();
  assert.equal(
    (
      await client.request("/api/library-import", "POST", {
        action: "commit",
        jobId: preview.jobId,
        cursor: 0,
      })
    ).status,
    503,
  );
  assert.equal(
    await prisma.userShow.count({ where: { userId: record.id } }),
    0,
  );
  assert.equal(
    await prisma.show.count({
      where: { tmdbId: raw.userShows[0].show.tmdbId },
    }),
    0,
  );
});

test("import cannot append unverified episodes to somebody elses custom catalog card", async () => {
  const { record, client } = await featureAccount();
  const existing = await fixture("series", 1, alice.id);
  const raw = importBackup(860000000);
  const backup = {
    ...raw,
    userShows: raw.userShows.map((t) => ({
      ...t,
      show: { ...t.show, name: existing.show.name, tmdbId: null },
    })),
  };
  const preview = await (
    await client.request("/api/library-import", "POST", {
      action: "preview",
      backup,
      mapping: { 0: existing.show.id },
    })
  ).json();
  const result = await (
    await client.request("/api/library-import", "POST", {
      action: "commit",
      jobId: preview.jobId,
      cursor: 0,
    })
  ).json();
  assert.equal(result.result.skipped, 1);
  assert.equal(result.result.added, 0);
  assert.equal(
    await prisma.episode.count({ where: { showId: existing.show.id } }),
    1,
  );
  assert.equal(
    await prisma.userShow.count({ where: { userId: record.id } }),
    0,
  );
});

test('a completed backup can start a fresh explicitly confirmed recovery without replaying an old job',async()=>{
 const {record,client}=await featureAccount();const raw=importBackup(870000000+Math.floor(Math.random()*100000));await seedImportCatalog(raw);
 const first=await (await client.request('/api/library-import','POST',{action:'preview',backup:raw})).json();await client.request('/api/library-import','POST',{action:'commit',jobId:first.jobId,cursor:0});await prisma.userShow.deleteMany({where:{userId:record.id}});
 const second=await (await client.request('/api/library-import','POST',{action:'preview',backup:raw,newRun:true})).json();assert.notEqual(second.jobId,first.jobId);assert.equal(await prisma.userShow.count({where:{userId:record.id}}),0);assert.equal((await client.request('/api/library-import','POST',{action:'commit',jobId:first.jobId,cursor:0})).status,404);
 await client.request('/api/library-import','POST',{action:'commit',jobId:second.jobId,cursor:0});assert.equal(await prisma.userShow.count({where:{userId:record.id}}),1);assert.equal((await prisma.user.findUniqueOrThrow({where:{id:record.id}})).popcorn,0);
});


test("actor pages reject malformed IDs and private marks require an authenticated account", async () => {
  const response=await guest.request("/api/actors/invalid");
  assert.equal(response.status,400);
  assert.match(response.headers.get("cache-control")||"",/no-store/);
  assert.equal((await guest.request("/api/actors/1/library")).status,401);
  assert.equal((await owner.request("/api/actors/invalid/library")).status,400);
});
test("actor library marks use owner, TMDB ID and media type without adding titles", async () => {
  const {actorLibrary}=await import("../src/lib/actor-library");
  const {record}=await featureAccount();
  const tmdbId=880000000+Math.floor(Math.random()*100000);
  const movie=await prisma.show.create({data:{name:"Actor movie",kind:"movie",tmdbId}});
  const series=await prisma.show.create({data:{name:"Actor series",kind:"series",tmdbId}});
  await prisma.userShow.create({data:{userId:record.id,showId:movie.id,kind:"movie"}});
  await prisma.userShow.create({data:{userId:alice.id,showId:series.id,kind:"series"}});
  const before=await prisma.userShow.count();
  assert.deepEqual(await actorLibrary(record.id,[{id:tmdbId,kind:"movie"},{id:tmdbId,kind:"series"}],prisma),[`movie:${tmdbId}`]);
  assert.deepEqual(await actorLibrary(bob.id,[{id:tmdbId,kind:"movie"},{id:tmdbId,kind:"series"}],prisma),[]);
  assert.equal(await prisma.userShow.count(),before);
});
test("TMDB actor links resolve the external ID rather than a colliding local Show ID", async () => {
  const local=await prisma.show.create({data:{name:"Local ID decoy",kind:"movie"}});
  const real=await prisma.show.create({data:{name:"Actor credited movie",kind:"movie",tmdbId:local.id}});
  const normal=await (await owner.request(`/api/shows/${local.id}?type=movie`)).json();
  assert.equal(normal.show.id,local.id);
  const response=await owner.request(`/api/shows/${local.id}?type=movie&source=tmdb`);
  assert.equal(response.status,200);
  assert.equal((await response.json()).show.id,real.id);
  assert.equal((await owner.request(`/api/shows/${local.id}?source=tmdb&type=wrong`)).status,400);
});

test("provider quota rejection survives resend handling without exposing provider payload",async()=>{
 const account=await pendingAccount();await prisma.pendingRegistration.update({where:{email:account.email},data:{sentAt:new Date(Date.now()-61000)}});
 mailFails=true;mailFailureCode=903;
 try {const response=await guest.request('/api/email-verification/request','POST',{email:account.email});assert.equal(response.status,503);const data=await response.json();assert.match(data.error,/MAIL-903/);assert.equal(data.error.includes('Sensitive provider'),false);assert.equal(data.error.includes(account.email),false);}finally{mailFails=false;mailFailureCode=0;}
});

test("daily quiz resumes the tenth frame, blocks an eleventh and rejects yesterday", async () => {
  const { record, client } = await featureAccount();
  const data = {
    targetId: 1,
    correctTitle: "Верный фильм",
    options: ["Верный фильм", "Другой фильм"],
    backdropUrl: "/fixture.jpg",
  };
  await prisma.popcornQuizRound.createMany({
    data: Array.from({ length: 9 }, () => ({
      userId: record.id,
      data,
      answered: true,
      correct: false,
    })),
  });
  const round = await prisma.popcornQuizRound.create({
    data: { userId: record.id, data },
  });
  for (let i = 0; i < 2; i++) {
    const response = await client.request("/api/popcorn?action=get-quiz");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.roundId, round.id);
    assert.equal(body.dailyUsed, 10);
    assert.equal(body.attemptsLeft, 0);
  }
  const answer = await (
    await client.request("/api/popcorn", "POST", {
      action: "submit-quiz",
      roundId: round.id,
      selectedTitle: "Верный фильм",
    })
  ).json();
  assert.equal(answer.reward, 1);
  assert.equal(answer.dailyAnswered, 10);
  const capped = await (
    await client.request("/api/popcorn?action=get-quiz")
  ).json();
  assert.equal(capped.limitReached, true);
  assert.equal(capped.roundId, undefined);
  assert.equal(
    await prisma.popcornQuizRound.count({ where: { userId: record.id } }),
    10,
  );
  const old = await prisma.popcornQuizRound.create({
    data: {
      userId: record.id,
      data,
      createdAt: new Date(Date.now() - 86400000),
    },
  });
  assert.equal(
    (
      await client.request("/api/popcorn", "POST", {
        action: "submit-quiz",
        roundId: old.id,
        selectedTitle: "Верный фильм",
      })
    ).status,
    409,
  );
});

test("quiz creation serializes parallel tabs and excludes weekly movies, aliases, frames and anime", async () => {
  const { getQuiz } = await import("../src/lib/popcorn-quiz");
  const { record } = await featureAccount();
  const data = {
    targetId: 1,
    correctTitle: "Старый фильм",
    options: ["Старый фильм"],
    backdropUrl: "https://image.tmdb.org/t/p/original/old.jpg",
  };
  await prisma.popcornQuizRound.create({
    data: {
      userId: record.id,
      data,
      answered: true,
      createdAt: new Date(Date.now() - 86400000),
    },
  });
  const results = [
    { id: 1, title: "Другой перевод", backdrop_path: "/other.jpg" },
    { id: 2, title: " СТАРЫЙ ФИЛЬМ ", backdrop_path: "/other2.jpg" },
    { id: 3, title: "Другой фильм", backdrop_path: "/old.jpg" },
    {
      id: 4,
      title: "Аниме",
      backdrop_path: "/anime.jpg",
      genre_ids: [16],
      original_language: "ja",
    },
    ...Array.from({ length: 20 }, (_, i) => ({
      id: i + 10,
      title: `Фильм ${i}`,
      backdrop_path: `/new${i}.jpg`,
    })),
  ].map((m) => ({
    genre_ids: [18],
    original_language: "en",
    release_date: "2020-01-01",
    ...m,
  }));
  const fetcher = (async () => Response.json({ results })) as typeof fetch;
  const rounds = await Promise.all(
    Array.from({ length: 3 }, () =>
      getQuiz(record.id, { db: prisma, apiKey: "fixture", fetcher }),
    ),
  );
  assert.equal(
    new Set(rounds.map((r) => ("roundId" in r ? r.roundId : undefined))).size,
    1,
  );
  const current = await prisma.popcornQuizRound.findFirstOrThrow({
    where: { userId: record.id, answered: false },
  });
  assert.ok((current.data as { targetId: number }).targetId >= 10);
  assert.equal(
    await prisma.popcornQuizRound.count({ where: { userId: record.id } }),
    2,
  );
  await prisma.popcornQuizRound.update({
    where: { id: current.id },
    data: { answered: true },
  });
  const queued = await getQuiz(record.id, { db: prisma, apiKey: "fixture", fetcher: async () => { throw Error("offline"); } });
  assert.ok("preview" in rounds[0] && rounds[0].preview && "backdropUrl" in queued);
  assert.equal(queued.backdropUrl, rounds[0].preview);
  assert.equal("queue" in queued, false);
  await prisma.popcornQuizRound.update({ where: { id: queued.roundId }, data: { answered: true, data: {} } });
  await assert.rejects(
    getQuiz(record.id, {
      db: prisma,
      apiKey: "fixture",
      fetcher: (async () =>
        Response.json({ results: [results[0]] })) as typeof fetch,
    }),
  );
  assert.equal(
    await prisma.popcornQuizRound.count({ where: { userId: record.id } }),
    3,
  );
});

test("reward history groups complete days before pagination without changing wallet or mixing users and debits", async () => {
  const { record, client } = await featureAccount();
  const day = new Date("2026-10-25T00:00:00Z"),
    yesterday = new Date("2026-10-24T00:00:00Z");
  const seed = (
    eventKey: string,
    category: string,
    amount: number,
    reason: string,
    date = day,
  ) => ({ userId: record.id, eventKey, category, amount, reason, day: date });
  await prisma.popcornEntry.createMany({
    data: [
      ...Array.from({ length: 25 }, (_, i) =>
        seed(`quiz-${i}`, "game", 1, "Верный ответ в викторине"),
      ),
      seed("duel", "game", 5, "Банк игры"),
      seed("previous", "game", 1, "Верный ответ в викторине", yesterday),
      seed("rating1", "activity", 2, "Личная оценка"),
      seed("rating2", "activity", 2, "Личная оценка"),
      seed("buy", "purchase", -10, "Предмет"),
      seed("refund", "purchase", 10, "Предмет"),
      seed("hidden", "game-event", 0, "Внутренняя запись"),
      seed("legacy", "legacy", 100, "Старый баланс"),
      ...Array.from({ length: 25 }, (_, i) =>
        seed(`other-${i}`, "activity", 1, `Причина ${i}`),
      ),
      {
        userId: alice.id,
        eventKey: "foreign-history-fixture",
        category: "game",
        amount: 999,
        reason: "Чужая игра",
        day,
      },
    ],
  });
  const before = await prisma.user.findUniqueOrThrow({
    where: { id: record.id },
  });
  const entries: {
    id: string;
    reason: string;
    amount: number;
    count: number;
    createdAt: string;
  }[] = [];
  let cursor: string | null = null;
  do {
    const response = await client.request(
      "/api/popcorn-history" +
        (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    entries.push(...body.items);
    cursor = body.nextCursor;
  } while (cursor);
  assert.equal(entries.length, 30);
  assert.equal(new Set(entries.map((v) => v.id)).size, 30);
  const games = entries.filter((v) => v.reason === "За мини-игры");
  assert.deepEqual(
    games.map((v) => v.amount),
    [30, 1],
  );
  assert.equal(games[0].count, 26);
  assert.equal(entries.find((v) => v.reason === "Личная оценка")?.amount, 4);
  assert.deepEqual(
    entries
      .filter((v) => v.reason === "Предмет")
      .map((v) => v.amount)
      .sort((a, b) => a - b),
    [-10, 10],
  );
  assert.ok(
    !entries.some(
      (v) =>
        v.reason.includes("Чужая") ||
        v.reason.includes("Внутренняя") ||
        v.reason === "Старый баланс",
    ),
  );
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: record.id } })).popcorn,
    before.popcorn,
  );
  assert.equal(
    (await client.request("/api/popcorn-history?cursor=invalid")).status,
    400,
  );
  assert.equal((await guest.request("/api/popcorn-history")).status, 401);
});

test("registration rejects missing name, mismatched passwords and missing consent before sending mail", async () => {
  await prisma.authRateLimit.deleteMany({});
  const username = 'invalid_' + randomBytes(3).toString('hex');
  const email = username + '@example.test';
  const valid = { username, email, password, name: 'Киноман', confirmPassword: password, consent: true };
  const initial = mailRequests.length;
  for (const invalid of [{ ...valid, name: '   ' }, { ...valid, confirmPassword: 'other-password' }, { ...valid, consent: false }, { ...valid, consent: 'true' }]) {
    assert.equal((await guest.request('/api/register', 'POST', invalid)).status, 400);
  }
  assert.equal(await prisma.pendingRegistration.count({ where: { email } }), 0);
  assert.equal(mailRequests.length, initial);
});

test("saved titles stay private and independent of profile favorites and viewing progress", async () => {
  const { record, client } = await featureAccount();
  const f = await fixture('series', 2, record.id);
  const path = `/api/user-shows/${f.show.id}`;
  assert.equal((await guest.request(path, 'PATCH', { isBookmarked: true })).status, 401);
  assert.equal((await client.request(path, 'PATCH', { isBookmarked: 'yes' })).status, 400);
  assert.equal((await client.request(path, 'PATCH', { isBookmarked: true, status: 'planned' })).status, 200);
  let row = await prisma.userShow.findUniqueOrThrow({where:{userId_showId:{userId:record.id,showId:f.show.id}}});
  assert.equal(row.isBookmarked, true); assert.equal(row.isFavorite, false);
  let profile = await (await guest.request(`/api/users/${record.username}`)).json();
  assert.equal(profile.favorites.some((x:{showId:number})=>x.showId===f.show.id), false);
  assert.equal((await client.request(path, 'PATCH', { isFavorite: true })).status, 200);
  profile = await (await guest.request(`/api/users/${record.username}`)).json();
  assert.equal(profile.favorites.length, 1);
  assert.equal((await client.request(path, 'PATCH', { isBookmarked: false })).status, 200);
  row = await prisma.userShow.findUniqueOrThrow({where:{id:row.id}});
  assert.equal(row.isFavorite, true); assert.equal(row.isBookmarked, false); assert.equal(row.status, 'planned');
  assert.equal(await prisma.episodeProgress.count({where:{userShowId:row.id}}), 0);
  const titles = await (await client.request('/api/user-shows?status=library')).json();
  assert.equal(titles.find((x:{showId:number})=>x.showId===f.show.id).isBookmarked, false);
  const backup = await (await client.request('/api/export')).json();
  assert.equal(backup.userShows.find((x:{show:{id:number}})=>x.show.id===f.show.id).settings.isBookmarked, false);
});


test('site themes cost 500, require ownership, preserve other slots and charge only once concurrently', async () => {
  await resetCosmetics(1000);
  await prisma.user.update({where:{id:alice.id},data:{siteTheme:null}});
  assert.equal((await guest.request('/api/site-theme')).status,401);
  assert.equal((await equip('theme-autumn-2026')).status,403);
  assert.equal((await buy('theme-autumn-2026',200)).status,409);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:alice.id}})).popcorn,1000);
  const results = await Promise.all([buy('theme-autumn-2026',500),buy('theme-autumn-2026',500)]);
  assert.ok(results.every(r=>r.status===200));
  assert.equal(await prisma.cosmeticPurchase.count({where:{userId:alice.id,itemId:'theme-autumn-2026'}}),1);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:alice.id}})).popcorn,500);
  assert.equal((await equip('theme-autumn-2026')).status,200);
  let user=await prisma.user.findUniqueOrThrow({where:{id:alice.id}});
  assert.equal(user.siteTheme,'theme-autumn-2026');assert.equal(user.avatarFrame,'frame-standard');assert.equal(user.profileStyle,'profile-standard');
  const response=await owner.request('/api/site-theme?userId='+bob.id);
  assert.match(response.headers.get('cache-control')!,/no-store/);
  assert.equal((await response.json()).theme,'theme-autumn-2026');
  assert.equal((await (await other.request('/api/site-theme')).json()).ownsAutumn,false);
  assert.equal((await equip('theme-mint')).status,200);
  assert.equal((await equip('theme-autumn-2026')).status,200);
  user=await prisma.user.findUniqueOrThrow({where:{id:alice.id}});assert.equal(user.popcorn,500);
  assert.equal(await prisma.popcornEntry.count({where:{userId:alice.id,eventKey:'purchase:theme-autumn-2026',amount:-500}}),1);
  await resetCosmetics(499);
  assert.equal((await buy('theme-autumn-2026',500)).status,409);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:alice.id}})).popcorn,499);
});

test('favorite order is owner-only, validates membership and preserves library timestamps and progress',async()=>{
  const shows=await Promise.all([1,2,3].map(i=>prisma.show.create({data:{name:`Favorite order ${i}`,kind:i===1?'movie':'series',countries:[],studios:[],genres:[],creators:[]}})));
  await prisma.userShow.updateMany({where:{userId:alice.id},data:{isFavorite:false,favoriteOrder:null}});
  const entries=await Promise.all(shows.map((show,i)=>prisma.userShow.create({data:{userId:alice.id,showId:show.id,isFavorite:true,status:'planned',updatedAt:new Date(2026,0,i+1)}})));
  const foreign=await prisma.userShow.create({data:{userId:bob.id,showId:shows[0].id,isFavorite:true}});
  const original=entries.toReversed().map(e=>e.id),reversed=[...original].reverse();
  const path='/api/favorites/order';
  assert.equal((await guest.request(path,'PATCH',{ids:reversed,previousIds:original})).status,401);
  assert.equal((await owner.request(path,'PATCH',{ids:[...original,foreign.id],previousIds:original})).status,409);
  for(const body of [{ids:[original[0],original[0]],previousIds:original},{ids:original,previousIds:original,userId:bob.id},{ids:['1'],previousIds:original}])assert.equal((await owner.request(path,'PATCH',body)).status,400);
  assert.equal((await owner.request(path,'PATCH',{ids:reversed,previousIds:original})).status,200);
  const list=await guest.request(`/api/users/${alice.username}/favorites`);assert.equal(list.status,200);assert.match(list.headers.get('cache-control')!,/no-store/);
  const result=await list.json();assert.deepEqual(result.items.map((i:{id:number})=>i.id),reversed);assert.equal(result.isOwnProfile,false);
  const profile=await(await guest.request(`/api/users/${alice.username}`)).json();assert.deepEqual(profile.favorites.map((i:{id:number})=>i.id),reversed);
  for(const entry of entries){const actual=await prisma.userShow.findUniqueOrThrow({where:{id:entry.id}});assert.equal(actual.updatedAt.getTime(),entry.updatedAt.getTime());assert.equal(actual.status,'planned');}
  assert.equal((await owner.request(path,'PATCH',{ids:original,previousIds:original})).status,409);
  const rejected=await fetch(base+path,{method:'PATCH',headers:{'Content-Type':'application/json',Origin:'https://untrusted.example',Cookie:[...owner.cookies].map(([k,v])=>`${k}=${v}`).join('; ')},body:JSON.stringify({ids:original,previousIds:reversed})});assert.equal(rejected.status,403);
  assert.equal((await prisma.userShow.findUniqueOrThrow({where:{id:foreign.id}})).favoriteOrder,null);
  assert.equal((await owner.request(`/api/user-shows/${entries[0].showId}`,'PATCH',{isFavorite:false})).status,200);
  assert.equal((await prisma.userShow.findUniqueOrThrow({where:{id:entries[0].id}})).favoriteOrder,null);
});


async function resetPromos() {
  await prisma.promoRedemption.deleteMany();await prisma.promoCode.deleteMany();await prisma.authRateLimit.deleteMany();
  await prisma.user.updateMany({where:{id:{in:[alice.id,bob.id]}},data:{popcorn:100}});
}
const redeem=(client:Client,code:string)=>client.request('/api/promo-codes/redeem','POST',{code});
test('promo codes authenticate, reject forged rewards, enforce dates and disabled codes',async()=>{
  await resetPromos();assert.equal((await redeem(guest,'WELCOME')).status,401);
  for(const input of [null,[],{}, {code:'WELCOME',reward:1000000},{code:'WELCOME',userId:bob.id},{code:'x'.repeat(129)}])assert.equal((await owner.request('/api/promo-codes/redeem','POST',input as object)).status,400);
  for(const [code,conditions] of [['OFF',{}],['FUTURE',{active:true,startsAt:new Date(Date.now()+3600000)}],['EXPIRED',{active:true,expiresAt:new Date(Date.now()-1000)}]] as const){await prisma.promoCode.create({data:{code,reward:50,...conditions}});assert.equal((await redeem(owner,code)).status,409);}
  assert.equal((await redeem(owner,'UNKNOWN')).status,404);assert.equal((await prisma.user.findUniqueOrThrow({where:{id:alice.id}})).popcorn,100);
  assert.equal(await prisma.promoRedemption.count(),0);
});
test('promo codes normalize input and concurrent retries credit once with an audit entry',async()=>{
  await resetPromos();const promo=await prisma.promoCode.create({data:{code:'HELLO_100',reward:100,active:true}});
  const results=await Promise.all([redeem(owner,' hello_100 '),redeem(owner,'HELLO_100'),redeem(owner,'HELLO_100')]);
  assert.equal(results.filter(r=>r.status===200).length,1);assert.equal(results.filter(r=>r.status===409).length,2);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:alice.id}})).popcorn,200);
  assert.equal(await prisma.promoRedemption.count({where:{promoCodeId:promo.id,userId:alice.id}}),1);
  assert.equal((await prisma.promoCode.findUniqueOrThrow({where:{id:promo.id}})).redeemedCount,1);
  assert.equal(await prisma.popcornEntry.count({where:{userId:alice.id,eventKey:`promo:${promo.id}`,amount:100}}),1);
  const history=await(await owner.request('/api/popcorn-history')).json();assert.ok(history.items.some((r:{reason:string;amount:number})=>r.reason==='Промокод HELLO_100'&&r.amount===100));
});
test('promo codes global limit holds across users and rejected attempts do not consume uses',async()=>{
  await resetPromos();const promo=await prisma.promoCode.create({data:{code:'ONE_USE',reward:75,active:true,maxActivations:1}});
  const results=await Promise.all([redeem(owner,promo.code),redeem(other,promo.code)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.equal((await prisma.promoCode.findUniqueOrThrow({where:{id:promo.id}})).redeemedCount,1);assert.equal(await prisma.promoRedemption.count({where:{promoCodeId:promo.id}}),1);
  const wallets=await prisma.user.findMany({where:{id:{in:[alice.id,bob.id]}},select:{popcorn:true}});assert.equal(wallets.reduce((s,w)=>s+w.popcorn,0),275);
});
test('promo codes roll back all changes on failure, reject cross-origin requests and limit guesses',async()=>{
  await resetPromos();const promo=await prisma.promoCode.create({data:{code:'ROLLBACK',reward:99,active:true,maxActivations:1}});
  await prisma.popcornEntry.create({data:{userId:alice.id,eventKey:`promo:${promo.id}`,category:'test-anchor',amount:0,reason:'Rollback fixture',day:new Date('2026-11-04')}});
  assert.equal((await redeem(owner,promo.code)).status,503);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:alice.id}})).popcorn,100);assert.equal((await prisma.promoCode.findUniqueOrThrow({where:{id:promo.id}})).redeemedCount,0);assert.equal(await prisma.promoRedemption.count({where:{promoCodeId:promo.id}}),0);
  const response=await fetch(base+'/api/promo-codes/redeem',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://untrusted.example',Cookie:[...owner.cookies].map(([k,v])=>`${k}=${v}`).join('; ')},body:JSON.stringify({code:promo.code})});assert.equal(response.status,403);
  // Exhaust a dedicated account's quota, not the owner used by later tests.
  const {client: limitedClient} = await featureAccount();
  let status=0;for(let i=0;i<21;i++)status=(await redeem(limitedClient,'MISSING')).status;assert.equal(status,429);
});


test('account access: only the pinned owner can manage roles and privileges never come from profile input', async()=>{
  assert.equal((await guest.request('/api/admin')).status,401);
  assert.equal((await other.request('/api/admin')).status,403);
  await prisma.siteOwner.create({data:{id:1,userId:alice.id}});
  assert.equal((await owner.request('/api/admin')).status,200);
  assert.equal((await owner.request('/api/account')).status,200);
  await prisma.user.update({where:{id:alice.id},data:{username:'owner_renamed'}});
  assert.equal((await owner.request('/api/admin')).status,200);
  await prisma.user.update({where:{id:alice.id},data:{username:alice.username}});
  await assert.rejects(prisma.siteOwner.create({data:{id:2,userId:bob.id}}));
  assert.equal((await other.request('/api/users/me','PATCH',{role:'admin',isAdmin:true,premiumUntil:'2099-01-01'})).status,200);
  assert.equal((await other.request('/api/admin')).status,403);
  assert.equal((await prisma.premiumPeriod.count({where:{userId:bob.id}})),0);
  const key=randomUUID();
  const body={action:'roleSave',requestKey:key,name:'Trusted fixture',color:'#906d42',icon:'◆',permissions:['moderate_comments']};
  assert.equal((await other.request('/api/admin','POST',body)).status,403);
  assert.equal((await owner.request('/api/admin','POST',{...body,permissions:['manage_roles']})).status,400);
  assert.equal((await owner.request('/api/admin','POST',body)).status,200);
  assert.equal((await owner.request('/api/admin','POST',body)).status,200);
  assert.equal(await prisma.siteRole.count({where:{name:'Trusted fixture'}}),1);
  assert.equal(await prisma.adminAudit.count({where:{requestKey:key}}),1);
  const role=await prisma.siteRole.findUniqueOrThrow({where:{name:'Trusted fixture'}});
  assert.equal((await owner.request('/api/admin','POST',{action:'roleGrant',requestKey:randomUUID(),userId:bob.id,roleId:role.id,expiresAt:null})).status,200);
  assert.equal((await other.request('/api/admin?tab=users')).status,403);
  assert.equal((await other.request('/api/admin?tab=promos')).status,403);
  assert.equal((await other.request('/api/admin?tab=comments')).status,200);
  const foreign=await prisma.comment.create({data:{userId:alice.id,showId,text:'Moderation fixture'}});
  assert.equal((await other.request(`/api/comments/${foreign.id}`,'DELETE')).status,200);
  await prisma.userRole.update({where:{userId_roleId:{userId:bob.id,roleId:role.id}},data:{expiresAt:new Date(Date.now()-1000)}});
  const protectedComment=await prisma.comment.create({data:{userId:alice.id,showId,text:'Expired role fixture'}});
  assert.equal((await other.request(`/api/comments/${protectedComment.id}`,'DELETE')).status,403);
  assert.equal((await owner.request(`/api/comments/${protectedComment.id}`,'DELETE')).status,200);
  const account=await (await other.request('/api/account')).json();assert.equal(account.moderate,false);assert.equal(account.owner,false);
  assert.equal((await owner.request('/api/admin','POST',{action:'roleGrant',requestKey:randomUUID(),userId:bob.id,roleId:'owner',expiresAt:null})).status,400);
  const csrf=await fetch(base+'/api/admin',{method:'POST',headers:{cookie:[...owner.cookies].map(([k,v])=>`${k}=${v}`).join('; '),'content-type':'application/json',origin:'https://evil.example'},body:JSON.stringify(body)});assert.equal(csrf.status,403);
});

test('account access: Premium purchase is atomic, idempotent, wallet scoped and extends the existing term', async()=>{
  await prisma.user.update({where:{id:bob.id},data:{popcorn:5000}});
  assert.equal((await guest.request('/api/premium','POST',{})).status,401);
  const body={requestKey:randomUUID(),expectedUntil:null,expectedPrice:2000};
  assert.equal((await other.request('/api/premium','POST',{...body,price:1})).status,400);
  assert.equal((await other.request('/api/premium','POST',{...body,expectedPrice:1})).status,400);
  const responses=await Promise.all([other.request('/api/premium','POST',body),other.request('/api/premium','POST',body)]);
  for(const r of responses)assert.equal(r.status,200,await r.text());
  assert.equal(await prisma.premiumPeriod.count({where:{userId:bob.id}}),1);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:bob.id}})).popcorn,3500);
  assert.equal(await prisma.popcornEntry.count({where:{userId:bob.id,category:'premium'}}),1);
  const first=await prisma.premiumPeriod.findFirstOrThrow({where:{userId:bob.id}});
  assert.equal(first.endsAt.getTime()-first.startsAt.getTime(),30*86400000);
  const early={requestKey:randomUUID(),expectedUntil:first.endsAt.toISOString(),expectedPrice:2000};
  assert.equal((await other.request('/api/premium','POST',early)).status,200);
  const second=await prisma.premiumPeriod.findFirstOrThrow({where:{userId:bob.id},orderBy:{endsAt:'desc'}});
  assert.equal(second.startsAt.getTime(),first.endsAt.getTime());
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:bob.id}})).popcorn,1500,'future monthly bonus is not paid early');
  assert.equal((await other.request('/api/premium','POST',{...early,requestKey:randomUUID()})).status,409,'stale quote rejected');
  assert.equal((await other.request('/api/premium','POST',{requestKey:randomUUID(),expectedUntil:second.endsAt.toISOString(),expectedPrice:2000})).status,409,'insufficient funds');
  assert.equal(await prisma.premiumPeriod.count({where:{userId:bob.id}}),2);
  assert.equal((await other.request('/api/statistics?days=30')).status,200);
  assert.equal((await owner.request('/api/statistics?days=30')).status,403,'administrator is not automatically Premium');
  assert.equal((await other.request('/api/cosmetics','POST',{action:'equip',itemId:'frame-premium-orbit'})).status,200);
  assert.equal((await other.request('/api/cosmetics','POST',{action:'equip',itemId:'theme-obsidian'})).status,200);
  assert.equal((await (await other.request('/api/site-theme')).json()).theme,'theme-obsidian');
  assert.equal((await owner.request('/api/cosmetics','POST',{action:'equip',itemId:'frame-premium-orbit'})).status,403);
});

test('account access: game rewards double exactly and duplicate rewards never pay twice', async()=>{
  const {credit}=await import('../src/lib/popcorn-economy');
  const before=(await prisma.user.findUniqueOrThrow({where:{id:bob.id}})).popcorn;
  for(let i=0;i<9;i++)assert.equal((await prisma.$transaction(tx=>credit(tx,bob.id,`premium-game-${i}`,'game',1,'Fixture'))).amount,2);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:bob.id}})).premiumBonusTenths,0);
  const duplicate=await prisma.$transaction(tx=>credit(tx,bob.id,'premium-game-0','game',1,'Fixture'));assert.equal(duplicate.duplicate,true);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:bob.id}})).premiumBonusTenths,0);
  assert.equal((await prisma.$transaction(tx=>credit(tx,bob.id,'premium-game-10','game',1,'Fixture'))).amount,2);
  const after=await prisma.user.findUniqueOrThrow({where:{id:bob.id}});assert.equal(after.popcorn,before+20);assert.equal(after.premiumBonusTenths,0);
  const ordinary=await prisma.$transaction(tx=>credit(tx,bob.id,'premium-not-game','daily',10,'Fixture'));assert.equal(ordinary.amount,10);
  await prisma.premiumPeriod.updateMany({where:{userId:bob.id},data:{revokedAt:new Date()}});
  assert.equal((await prisma.$transaction(tx=>credit(tx,bob.id,'premium-expired-game','game',1,'Fixture'))).amount,1);
});

test('account access: revocation removes Premium access but keeps earned achievements and ordinary purchases', async()=>{
  assert.equal((await other.request('/api/statistics')).status,403);
  assert.equal((await other.request('/api/cosmetics','POST',{action:'equip',itemId:'frame-premium-orbit'})).status,403);
  assert.equal((await (await other.request('/api/site-theme')).json()).theme,null);
  const cosmetics=await (await other.request('/api/cosmetics')).json();assert.equal(cosmetics.user.avatarFrame,'frame-standard');assert.equal(cosmetics.entitlements.includes('frame-premium-orbit'),false);
  const achievements=await (await guest.request(`/api/users/${bob.username}/achievements`)).json();assert.equal(achievements.find((a:{id:string})=>a.id==='premium_first').unlocked,true);
  const badges=await (await guest.request('/api/account-badges?ids='+bob.id)).json();assert.equal(badges[bob.id].some((b:{name:string})=>b.name==='Premium'),false);
});

test('account access: owner grants and future monthly bonuses are idempotent', async()=>{
  const body={action:'premiumGrant',requestKey:randomUUID(),userId:bob.id,periods:2};
  const before=(await prisma.user.findUniqueOrThrow({where:{id:bob.id}})).popcorn;
  for(const r of await Promise.all([owner.request('/api/admin','POST',body),owner.request('/api/admin','POST',body)]))assert.equal(r.status,200,await r.text());
  assert.equal(await prisma.premiumPeriod.count({where:{userId:bob.id,source:'gift'}}),2);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:bob.id}})).popcorn,before+500);
  const future=await prisma.premiumPeriod.findFirstOrThrow({where:{userId:bob.id,source:'gift',bonusPaidAt:null}});
  await prisma.premiumPeriod.update({where:{id:future.id},data:{startsAt:new Date(Date.now()-1000)}});
  for(const r of await Promise.all([other.request('/api/account'),other.request('/api/account')]))assert.equal(r.status,200);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:bob.id}})).popcorn,before+1000);
  assert.equal(await prisma.popcornEntry.count({where:{userId:bob.id,eventKey:`premium-bonus:${future.id}`}}),1);
  assert.equal((await owner.request('/api/admin','POST',{action:'premiumRevoke',requestKey:randomUUID(),userId:bob.id})).status,200);
  assert.equal((await (await other.request('/api/account')).json()).premium.active,false);
});

test('account access: administrator-created promo activates through the existing redemption flow', async()=>{
  const code='ACCESS_'+randomBytes(6).toString('hex').toUpperCase();
  const body={action:'promoCreate',requestKey:randomUUID(),code,reward:55,startsAt:null,expiresAt:new Date(Date.now()+86400000).toISOString(),maxActivations:1};
  assert.equal((await other.request('/api/admin','POST',body)).status,403);
  assert.equal((await owner.request('/api/admin','POST',body)).status,200);
  const row=await prisma.promoCode.findUniqueOrThrow({where:{code}});assert.equal(row.active,true);
  assert.equal((await other.request('/api/promo-codes/redeem','POST',{code})).status,200);
  assert.equal((await owner.request('/api/promo-codes/redeem','POST',{code})).status,409);
  assert.equal((await owner.request('/api/admin','POST',{action:'promoToggle',requestKey:randomUUID(),promoId:row.id,active:false})).status,200);
  assert.equal((await prisma.promoCode.findUniqueOrThrow({where:{id:row.id}})).active,false);
});

test('account access: curators can publish only public catalog data and cannot edit another curator draft', async()=>{
 const grant={action:'roleGrant',requestKey:randomUUID(),userId:bob.id,roleId:'curator',expiresAt:null};
 assert.equal((await other.request('/api/picks?manage=1')).status,403);
 assert.equal((await owner.request('/api/admin','POST',grant)).status,200);
 const body={id:null,name:'Public curator fixture',description:'A public recommendation',showIds:[showId],published:true};
 assert.equal((await other.request('/api/picks','POST',body)).status,200);
 const publicList=await (await guest.request('/api/picks')).json();assert.equal(publicList.items[0].name,body.name);assert.equal(publicList.items[0].shows[0].id,showId);
 const own=await prisma.editorialPick.findFirstOrThrow({where:{userId:bob.id}});
 assert.equal((await owner.request('/api/picks','POST',{...body,id:own.id,published:false})).status,200);
 assert.equal((await (await guest.request('/api/picks')).json()).items.length,0);
 const foreign=await prisma.editorialPick.create({data:{userId:alice.id,name:'Private draft',description:'Hidden',showIds:[showId],published:false}});
 assert.equal((await other.request('/api/picks','POST',{...body,id:foreign.id})).status,403);
 assert.equal((await guest.request('/api/picks?manage=1')).status,401);
 assert.equal((await other.request('/api/admin','POST',{action:'promoCreate',requestKey:randomUUID(),code:'FORGED',reward:1000000})).status,403);
});

test('account access: statistics stay private, validate the range and ignore foreign or undated episode progress',async()=>{
 const key=randomUUID();assert.equal((await owner.request('/api/admin','POST',{action:'premiumGrant',requestKey:key,userId:bob.id,periods:1})).status,200);
 const b=await prisma.userShow.findUniqueOrThrow({where:{userId_showId:{userId:bob.id,showId}},include:{show:{include:{episodes:true}}}});
 await prisma.episodeProgress.update({where:{id:foreignProgressId},data:{watched:true,watchedAt:new Date()}});
 await prisma.episodeProgress.create({data:{userShowId:b.id,episodeId:otherEpisodeId,watched:true,watchedAt:new Date()}});
 await prisma.episodeProgress.create({data:{userShowId:b.id,episodeId:b.show.episodes[1].id,watched:true,watchedAt:null}});
 assert.equal((await guest.request('/api/statistics')).status,401);
 assert.equal((await other.request('/api/statistics?days=999')).status,400);
 const stats=await (await other.request('/api/statistics?days=30&userId='+alice.id)).json();assert.ok(stats.totals.episodes>=2);assert.equal(stats.totals.undated,1);assert.equal(stats.daily.length,30);assert.ok(stats.totals.minutes>=90);
 const future=await prisma.premiumPeriod.create({data:{userId:bob.id,requestKey:randomUUID(),source:'gift',startsAt:new Date(Date.now()-1000),endsAt:new Date(Date.now()+86400000),revokedAt:new Date(Date.now()-2000)}});
 const before=await (await guest.request(`/api/users/${bob.username}/achievements`)).json();
 await prisma.premiumPeriod.delete({where:{id:future.id}});
 const after=await (await guest.request(`/api/users/${bob.username}/achievements`)).json();assert.deepEqual(before,after,'never-started cancelled periods cannot unlock achievements later');
});

test('viewing statistics: Premium gate, private totals, import isolation, manual marks and undo preserve provenance',async()=>{
 const {record,client}=await featureAccount();
 assert.equal((await client.request('/api/statistics')).status,403);
 await prisma.premiumPeriod.create({data:{userId:record.id,requestKey:randomUUID(),source:'gift',startsAt:new Date(Date.now()-1000),endsAt:new Date(Date.now()+86400000)}});
 assert.equal((await client.request('/api/statistics?days=31')).status,400);
 assert.equal((await client.request('/api/statistics?timeZone=Not_A_Zone')).status,400);
 const raw=importBackup(890000000+Math.floor(Math.random()*100000));raw.userShows[0].progress[0].watchedAt=new Date().toISOString();await seedImportCatalog(raw);
 const preview=await(await client.request('/api/library-import','POST',{action:'preview',backup:raw})).json();
 assert.equal((await client.request('/api/library-import','POST',{action:'commit',jobId:preview.jobId,cursor:0})).status,200);
 const imported=await prisma.userShow.findFirstOrThrow({where:{userId:record.id},include:{progress:true,show:{include:{episodes:true}}}});
 assert.equal(imported.progress.find(p=>p.watched)?.statisticsSource,'import');
 let response=await client.request('/api/statistics?days=30');assert.match(response.headers.get('cache-control')!,/private/);let report=await response.json();assert.equal(report.totals.episodes,1);assert.equal(report.totals.imported,1);assert.equal(report.activity.activeDays,0);
 const path=`/api/user-shows/${imported.showId}`;const watched=imported.progress.find(p=>p.watched)!;
 assert.equal((await client.request(path,'POST',{episodeId:watched.episodeId,watched:true})).status,200);
 assert.equal((await prisma.episodeProgress.findUniqueOrThrow({where:{id:watched.id}})).statisticsSource,'import','repeated marks cannot launder an import');
 const pending=imported.show.episodes.find(e=>e.id!==watched.episodeId)!;
 assert.equal((await client.request(path,'POST',{episodeId:pending.id,watched:true})).status,200);
 const manual=await prisma.episodeProgress.findFirstOrThrow({where:{userShowId:imported.id,episodeId:pending.id}});assert.equal(manual.statisticsSource,'manual');
 report=await(await client.request('/api/statistics?days=90&timeZone=Asia%2FYekaterinburg&userId='+alice.id)).json();assert.equal(report.totals.episodes,2);assert.equal(report.activity.activeDays,1);assert.equal(report.totals.imported,1);assert.equal(report.daily.length,90);assert.equal(report.timeZone,'Asia/Yekaterinburg');assert.equal(report.percentile.views,2);
 assert.equal((await client.request(path,'POST',{episodeId:pending.id,watched:true})).status,200);assert.equal((await prisma.episodeProgress.findUniqueOrThrow({where:{id:manual.id}})).watchedAt?.getTime(),manual.watchedAt?.getTime());
 // Quick mark on an existing, unwatched imported row must restore its source on undo.
 assert.equal((await client.request(path,'POST',{episodeId:pending.id,watched:false})).status,200);
 await prisma.episodeProgress.update({where:{id:manual.id},data:{statisticsSource:'import'}});
 const fresh=await prisma.userShow.findUniqueOrThrow({where:{id:imported.id}});
 const quick=await client.request(`/api/user-shows/${imported.id}/quick-progress`,'POST',{action:'mark',expectedUpdatedAt:fresh.updatedAt.toISOString(),expectedEpisodeId:pending.id});assert.equal(quick.status,200);const result=await quick.json();
 assert.equal((await prisma.episodeProgress.findUniqueOrThrow({where:{id:manual.id}})).statisticsSource,'manual');
 assert.equal((await client.request(`/api/user-shows/${imported.id}/quick-progress`,'POST',{action:'undo',token:result.undoToken})).status,200);
 assert.equal((await prisma.episodeProgress.findUniqueOrThrow({where:{id:manual.id}})).statisticsSource,'import');
});

test('viewing statistics: percentile uses canonical counters, excludes zero viewers and treats equal scores as ties',async()=>{
 const {record,client}=await featureAccount();await prisma.premiumPeriod.create({data:{userId:record.id,requestKey:randomUUID(),source:'gift',startsAt:new Date(Date.now()-1000),endsAt:new Date(Date.now()+86400000)}});
 const movie=await prisma.show.create({data:{name:'Ranking movie',kind:'movie',runtime:100,countries:[],genres:[],creators:[],studios:[],episodes:{create:[{season:1,episode:1},{season:1,episode:2}]}},include:{episodes:true}});
 const me=await prisma.userShow.create({data:{userId:record.id,showId:movie.id,status:'completed'}});await prisma.episodeProgress.createMany({data:movie.episodes.map(e=>({userShowId:me.id,episodeId:e.id,watched:true}))});
 const tied=await featureAccount();await prisma.userShow.create({data:{userId:tied.record.id,showId:movie.id,status:'completed'}});
 const empty=await featureAccount();await prisma.userShow.create({data:{userId:empty.record.id,showId:movie.id,status:'planned'}});
 const r=await(await client.request('/api/statistics')).json();assert.equal(r.percentile.views,1);assert.equal(r.totals.movies,1);assert.equal(r.totals.minutes,100);assert.equal(r.percentile.value,0,'no positive viewer can have fewer than one viewing');assert.ok(r.percentile.participants>=1);
 assert.equal(JSON.stringify(r).includes(tied.record.id),false);assert.equal(JSON.stringify(r).includes(empty.record.id),false);
});

test('premium social: weekly purchase is scoped, idempotent and mixed renewals pay the correct bonus only at activation',async()=>{
 const {record,client}=await featureAccount();await prisma.user.update({where:{id:record.id},data:{popcorn:5000}});const key=randomUUID();
 const body={requestKey:key,expectedUntil:null,expectedPrice:1290,days:7};
 assert.equal((await client.request('/api/premium','POST',{...body,expectedPrice:1})).status,400);assert.equal((await client.request('/api/premium','POST',{...body,days:8})).status,400);
 let response=await client.request('/api/premium','POST',body);assert.equal(response.status,200);let result=await response.json();assert.equal(result.balance,3860);
 const weekly=await prisma.premiumPeriod.findFirstOrThrow({where:{userId:record.id}});assert.equal(weekly.endsAt.getTime()-weekly.startsAt.getTime(),7*86400000);assert.equal(weekly.activationBonus,150);assert.ok(weekly.bonusPaidAt);
 assert.equal((await client.request('/api/premium','POST',body)).status,200);assert.equal((await prisma.user.findUniqueOrThrow({where:{id:record.id}})).popcorn,3860);
 assert.equal((await client.request('/api/premium','POST',{...body,days:30,expectedPrice:2000})).status,409);
 response=await client.request('/api/premium','POST',{requestKey:randomUUID(),expectedUntil:weekly.endsAt.toISOString(),expectedPrice:2000,days:30});assert.equal(response.status,200);result=await response.json();assert.equal(result.balance,1860,'future monthly bonus is not paid early');
 const month=await prisma.premiumPeriod.findFirstOrThrow({where:{userId:record.id,durationDays:30}});assert.equal(month.startsAt.getTime(),weekly.endsAt.getTime());assert.equal(month.endsAt.getTime()-month.startsAt.getTime(),30*86400000);assert.equal(month.bonusPaidAt,null);
 const {settlePremiumBonus}=await import('../src/lib/premium');const {lockWallet}=await import('../src/lib/popcorn-economy');const future=new Date(month.startsAt.getTime()+1000);
 for(let i=0;i<2;i++)await prisma.$transaction(async tx=>{await lockWallet(tx,record.id);await settlePremiumBonus(tx,record.id,future)});
 assert.equal((await prisma.user.findUniqueOrThrow({where:{id:record.id}})).popcorn,2360);assert.deepEqual((await prisma.popcornEntry.findMany({where:{userId:record.id,category:'premium'},orderBy:{createdAt:'asc'}})).map(p=>p.amount),[150,500]);
});

test('premium social: incoming requests are private, read-all preserves new requests and direct actions require the recipient',async()=>{
 const {record,client}=await featureAccount();
 assert.equal((await owner.request('/api/friendships','POST',{targetUserId:record.id})).status,200);
 let inbox=await(await client.request('/api/notifications?mode=unread')).json();assert.equal(inbox.friendRequests.length,1);assert.equal(inbox.unreadCount,1);const first=inbox.friendRequests[0];
 assert.equal((await other.request('/api/friendships','POST',{targetUserId:record.id})).status,200);
 assert.equal((await client.request('/api/notifications','PATCH',{all:true,throughId:inbox.latestId,throughFriendId:inbox.latestFriendId})).status,200);
 inbox=await(await client.request('/api/notifications?mode=unread')).json();assert.equal(inbox.friendRequests.length,1);assert.equal(inbox.friendRequests[0].user.id,bob.id);assert.equal((await prisma.friendship.findUniqueOrThrow({where:{id:first.id}})).status,'pending');
 const path=`/api/notifications/friends/${first.id}`;
 assert.equal((await guest.request(path,'POST',{action:'accept'})).status,401);assert.equal((await owner.request(path,'POST',{action:'accept'})).status,409);assert.equal((await other.request(path,'POST',{action:'accept'})).status,409);
 assert.equal((await client.request(path,'POST',{action:'bad'})).status,400);
 const csrf=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://evil.example',Cookie:[...client.cookies].map(([k,v])=>`${k}=${v}`).join('; ')},body:JSON.stringify({action:'accept'})});assert.equal(csrf.status,403);
 assert.equal((await client.request(path,'POST',{action:'accept'})).status,200);assert.equal((await client.request(path,'POST',{action:'accept'})).status,409);
 assert.equal((await prisma.friendship.findUniqueOrThrow({where:{id:first.id}})).status,'accepted');
 const second=inbox.friendRequests[0];assert.equal((await client.request(`/api/notifications/friends/${second.id}`,'POST',{action:'decline'})).status,200);assert.equal(await prisma.friendship.count({where:{id:second.id}}),0);
 inbox=await(await client.request('/api/notifications?mode=all')).json();assert.equal(inbox.friendRequests.length,0);
});

test('premium social: personal covers enforce ownership, decode images, survive expiry and restore with renewal',async()=>{
 const {record,client}=await featureAccount();const path=`/api/users/${record.username}/banner`;
 assert.equal((await client.request(path,'POST',{action:'reset'})).status,403);
 const period=await prisma.premiumPeriod.create({data:{userId:record.id,requestKey:randomUUID(),startsAt:new Date(Date.now()-1000),endsAt:new Date(Date.now()+86400000),source:'gift'}});
 assert.equal((await other.request(path,'POST',{action:'reset'})).status,403);assert.equal((await client.request(path,'POST',{bannerUrl:'https://untrusted.example/image.png'})).status,400);
 const invalid=new FormData();invalid.append('file',new Blob(['not a picture'],{type:'image/png'}),'bad.png');assert.equal((await client.request(path,'POST',invalid)).status,400);
 const {saveProfileBanner}=await import('../src/lib/profile-banner');const sharp=(await import('sharp')).default;const bytes=await sharp({create:{width:400,height:150,channels:3,background:'#ab8bd4'}}).png().toBuffer();let uploaded=0;
 const fake=async(encoded:Buffer)=>{uploaded++;assert.equal((await sharp(encoded).metadata()).format,'webp');return 'https://example.test/profile-banner.webp'};
 await saveProfileBanner(record.id,record.username,bytes,fake,prisma);assert.equal(uploaded,1);assert.equal((await(await guest.request(`/api/users/${record.username}`)).json()).user.bannerUrl,'https://example.test/profile-banner.webp');
 await prisma.user.update({where:{id:record.id},data:{avatarFrame:'frame-premium-orbit',siteTheme:'theme-obsidian'}});
 await prisma.premiumPeriod.update({where:{id:period.id},data:{endsAt:new Date(Date.now()-1)}});
 assert.equal((await(await guest.request(`/api/users/${record.username}`)).json()).user.bannerUrl,null);assert.equal((await prisma.user.findUniqueOrThrow({where:{id:record.id}})).bannerUrl,'https://example.test/profile-banner.webp');
 assert.equal((await(await client.request('/api/site-theme')).json()).theme,null);assert.equal((await(await guest.request(`/api/users/${record.username}`)).json()).user.avatarFrame,'frame-standard');
 await assert.rejects(saveProfileBanner(record.id,record.username,bytes,fake,prisma));assert.equal(uploaded,1);
 await prisma.premiumPeriod.create({data:{userId:record.id,requestKey:randomUUID(),startsAt:new Date(Date.now()-1000),endsAt:new Date(Date.now()+86400000),durationDays:7,activationBonus:150,source:'gift'}});
 assert.equal((await(await guest.request(`/api/users/${record.username}`)).json()).user.bannerUrl,'https://example.test/profile-banner.webp');
 assert.equal((await(await client.request('/api/site-theme')).json()).theme,'theme-obsidian');assert.equal((await(await guest.request(`/api/users/${record.username}`)).json()).user.avatarFrame,'frame-premium-orbit');
 assert.equal((await client.request(path,'POST',{action:'reset'})).status,200);assert.equal((await prisma.user.findUniqueOrThrow({where:{id:record.id}})).bannerUrl,null);
});

test('animated frames: golden light is charged once, persists without Premium, and orbit still needs active Premium',async()=>{
 const {record,client}=await featureAccount();await prisma.user.update({where:{id:record.id},data:{popcorn:240}});
 const purchase={action:'purchase',itemId:'frame-gold-light',expectedPrice:120};assert.equal((await client.request('/api/cosmetics','POST',{...purchase,expectedPrice:0})).status,409);
 const responses=await Promise.all([client.request('/api/cosmetics','POST',purchase),client.request('/api/cosmetics','POST',purchase)]);assert.ok(responses.every(r=>r.status===200||r.status===201));assert.equal((await prisma.user.findUniqueOrThrow({where:{id:record.id}})).popcorn,120);assert.equal(await prisma.cosmeticPurchase.count({where:{userId:record.id,itemId:'frame-gold-light'}}),1);
 assert.equal((await client.request('/api/cosmetics','POST',{action:'equip',itemId:'frame-gold-light'})).status,200);assert.equal((await(await guest.request(`/api/users/${record.username}`)).json()).user.avatarFrame,'frame-gold-light');assert.equal((await client.request('/api/cosmetics','POST',{action:'equip',itemId:'frame-premium-orbit'})).status,403);
 const period=await prisma.premiumPeriod.create({data:{userId:record.id,requestKey:randomUUID(),source:'gift',startsAt:new Date(Date.now()-1000),endsAt:new Date(Date.now()+86400000)}});assert.equal((await client.request('/api/cosmetics','POST',{action:'equip',itemId:'frame-premium-orbit'})).status,200);
 await prisma.premiumPeriod.update({where:{id:period.id},data:{revokedAt:new Date()}});assert.equal((await(await guest.request(`/api/users/${record.username}`)).json()).user.avatarFrame,'frame-standard');assert.equal((await client.request('/api/cosmetics','POST',{action:'equip',itemId:'frame-gold-light'})).status,200);assert.equal((await prisma.user.findUniqueOrThrow({where:{id:record.id}})).popcorn,120);
});

test('avatar appearance: public batch returns current frames, preserves badge API and bounds input',async()=>{
 const {record}=await featureAccount();
 await prisma.user.update({where:{id:record.id},data:{avatarFrame:'frame-gold-light',avatarUrl:'https://example.test/new-avatar.webp'}});
 const path='/api/account-badges?ids='+record.id;
 const original=await(await guest.request(path)).json();assert.ok(Array.isArray(original[record.id]));assert.equal(original.frames,undefined);
 const response=await guest.request(path+'&appearance=1');assert.equal(response.status,200);
 const data=await response.json();assert.equal(data.frames[record.id],'frame-gold-light');assert.ok(Array.isArray(data.badges[record.id]));assert.equal(data.avatars[record.id],'https://example.test/new-avatar.webp');assert.deepEqual(Object.keys(data).sort(),['avatars','badges','frames']);
 await prisma.user.update({where:{id:record.id},data:{avatarFrame:'frame-stars',avatarUrl:null}});
 const changed=await(await guest.request(path+'&appearance=1')).json();assert.equal(changed.frames[record.id],'frame-stars');assert.equal(changed.avatars[record.id],null);
 assert.equal((await guest.request('/api/account-badges?appearance=1&ids='+Array.from({length:51},(_,i)=>'u'+i).join(','))).status,400);
 assert.equal((await guest.request('/api/account-badges?appearance=1&ids=%3Cscript%3E')).status,400);
});

test('mobile bearer sessions: login, shared progress, identity isolation, revocation and password changes', async () => {
  const mobilePassword = randomBytes(20).toString('hex');
  const mobileUser = await prisma.user.create({ data: {
    email: `${randomUUID()}@example.test`, username: `mobile_${randomBytes(4).toString('hex')}`,
    passwordHash: await bcrypt.hash(mobilePassword, 10), name: 'Mobile fixture',
  } });
  const login = (password = mobilePassword, extraHeaders: Record<string,string> = {}) => fetch(`${base}/api/mobile/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ email: ` ${mobileUser.email.toUpperCase()} `, password }),
  });
  assert.equal((await login('incorrect')).status, 401);
  assert.equal((await login(mobilePassword, { origin: 'https://foreign.example' })).status, 403);
  const response = await login();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  const { token, expiresAt, user } = await response.json();
  assert.equal(user.id, mobileUser.id);
  assert.equal(user.passwordHash, undefined);
  assert.match(token, /^ehm_[A-Za-z0-9_-]{43}$/);
  assert.ok(Date.parse(expiresAt) > Date.now());
  const stored = await prisma.session.findFirstOrThrow({ where: { userId: mobileUser.id } });
  assert.notEqual(stored.sessionToken, token, 'database only stores a token hash');
  assert.match(stored.sessionToken, /^mobile:[a-f0-9]{64}$/);
  const headers = { authorization: `Bearer ${token}` };
  const mobileRequest = (path:string, method='GET', body?:object, extraHeaders:Record<string,string>={}) => fetch(base+path, {
    method, headers: {...headers,...extraHeaders,...(body?{'Content-Type':'application/json'}:{})}, body:body?JSON.stringify(body):undefined,
  });
  assert.equal((await fetch(`${base}/api/mobile/session`)).status, 401);
  assert.equal((await mobileRequest('/api/mobile/session')).status, 200);
  assert.equal((await (await mobileRequest('/api/users/me')).json()).id, mobileUser.id);
  const browserCookies = [...owner.cookies].map(([key,value])=>`${key}=${value}`).join('; ');
  assert.equal((await (await mobileRequest('/api/users/me','GET',undefined,{cookie:browserCookies})).json()).id,mobileUser.id,'explicit bearer determines identity');
  assert.equal((await mobileRequest('/api/user-shows','GET',undefined,{cookie:browserCookies,authorization:'Bearer invalid'})).status,401,'invalid bearer cannot fall back to web session');
  const mobileShow = await prisma.show.create({ data: {name:'Mobile sync fixture',kind:'series',episodes:{create:[{season:1,episode:1},{season:1,episode:2}]}},include:{episodes:true} });
  const entry = await prisma.userShow.create({data:{userId:mobileUser.id,showId:mobileShow.id,kind:'series',status:'watching',totalEpisodes:2}});
  const foreignEntry = await prisma.userShow.create({data:{userId:bob.id,showId:mobileShow.id,kind:'series',status:'watching',totalEpisodes:2}});
  const listResponse = await mobileRequest('/api/user-shows?status=library');
  assert.equal(listResponse.status,200);
  const list = await listResponse.json();
  assert.equal(list.length,1);assert.equal(list[0].userShowId,entry.id);
  const markBody={action:'mark',expectedUpdatedAt:list[0].updatedAt,expectedEpisodeId:mobileShow.episodes[0].id};
  const marked = await mobileRequest(`/api/user-shows/${entry.id}/quick-progress`,'POST',markBody);
  assert.equal(marked.status,200);
  const markData=await marked.json();
  assert.equal((await prisma.episodeProgress.findFirstOrThrow({where:{userShowId:entry.id,episodeId:mobileShow.episodes[0].id}})).watched,true,'same server data as website');
  assert.equal((await mobileRequest(`/api/user-shows/${entry.id}/quick-progress`,'POST',markBody)).status,409,'stale write rejected');
  assert.equal((await mobileRequest(`/api/user-shows/${foreignEntry.id}/quick-progress`,'POST',{...markBody,expectedUpdatedAt:foreignEntry.updatedAt.toISOString()})).status,404,'other user progress protected');
  assert.equal((await mobileRequest(`/api/user-shows/${entry.id}/quick-progress`,'POST',{action:'undo',token:markData.undoToken})).status,200);
  assert.equal((await prisma.episodeProgress.findFirst({where:{userShowId:entry.id,watched:true}})),null);
  assert.equal((await mobileRequest('/api/mobile/session','DELETE')).status,200);
  assert.equal((await mobileRequest('/api/user-shows?status=library')).status,401);
  const second=await (await login()).json();
  await prisma.session.updateMany({where:{userId:mobileUser.id},data:{expires:new Date(Date.now()-1000)}});
  assert.equal((await fetch(`${base}/api/mobile/session`,{headers:{authorization:`Bearer ${second.token}`}})).status,401,'expired session rejected');
  const third=await (await login()).json();
  await prisma.user.update({where:{id:mobileUser.id},data:{passwordHash:await bcrypt.hash(randomBytes(20).toString('hex'),10)}});
  assert.equal((await fetch(`${base}/api/user-shows?status=library`,{headers:{authorization:`Bearer ${third.token}`}})).status,401,'password change invalidates mobile sessions');
});

test('tracker calendar: exposes stored dates and titles without changing personal progress',async()=>{
 const {record,client}=await featureAccount();
 const show=await prisma.show.create({data:{name:'Calendar fixture',kind:'series'}});
 const ep=await prisma.episode.create({data:{showId:show.id,season:1,episode:1,name:'Начало',airDate:new Date('2026-11-12T00:00:00Z')}});
 const entry=await prisma.userShow.create({data:{userId:record.id,showId:show.id,status:'watching',totalEpisodes:1,totalSeasons:1}});
 const progress=await prisma.episodeProgress.create({data:{userShowId:entry.id,episodeId:ep.id,watched:true,stoppedAt:'12:34',watchedAt:new Date('2026-11-01T12:00:00Z')}});
 for(const query of ['','?schedule=1&season=1']){
  const response=await client.request(`/api/user-shows/${show.id}${query}`);assert.equal(response.status,200);
  const data=await response.json();assert.equal(data.seasons[0].episodes[0].airDate,'2026-11-12');assert.equal(data.seasons[0].episodes[0].name,'Начало');assert.equal(data.seasons[0].episodes[0].watched,true);assert.equal(data.seasons[0].episodes[0].stoppedAt,'12:34');
 }
 assert.equal((await guest.request(`/api/user-shows/${show.id}?schedule=1`)).status,401);
 const after=await prisma.episodeProgress.findUniqueOrThrow({where:{id:progress.id}});assert.equal(after.watchedAt?.toISOString(),progress.watchedAt?.toISOString());assert.equal(after.stoppedAt,'12:34');
});

test('avatar session: old cookies return the current photo on the first session read',async()=>{
 const {record,client}=await featureAccount();const oldCookies=new Map(client.cookies);
 const image='https://example.test/current-avatar.webp';
 await prisma.user.update({where:{id:record.id},data:{avatarUrl:image,avatarFrame:'frame-gold-light'}});
 client.cookies=new Map(oldCookies);
 const response=await client.request('/api/auth/session');assert.equal(response.status,200);const data=await response.json();assert.equal(data.user.id,record.id);assert.equal(data.user.image,image);assert.equal(data.user.avatarFrame,'frame-gold-light');
 await prisma.user.update({where:{id:record.id},data:{avatarUrl:null}});
 client.cookies=new Map(oldCookies);const removed=await(await client.request('/api/auth/session')).json();assert.equal(removed.user.image,null);assert.equal(removed.user.id,record.id);
});

test('title images: public metadata is bounded to a valid catalogue title and never returns private data',async()=>{
 const show=await prisma.show.create({data:{name:'No remote images',kind:'movie'}});
 const response=await guest.request(`/api/shows/${show.id}/images`);assert.equal(response.status,200);assert.deepEqual(await response.json(),{images:[]});
 assert.equal((await guest.request('/api/shows/not-an-id/images')).status,400);
 assert.equal((await guest.request('/api/shows/0/images')).status,400);
 assert.equal((await guest.request('/api/shows/99999999/images')).status,404);
});

test('cosmetic promo grants permanent ownership once, preserves balance and rejects restricted gifts', async () => {
  await prisma.siteOwner.upsert({where:{id:1},update:{userId:alice.id},create:{id:1,userId:alice.id}});
  const {client,record} = await featureAccount();
  const create = (code:string,itemId:string) => owner.request('/api/admin','POST',{
    action:'promoCreate',requestKey:randomUUID(),code,itemId,maxActivations:null,startsAt:null,expiresAt:null
  });
  const equip = (itemId:string) => client.request('/api/cosmetics','POST',{action:'equip',itemId});
  for(const item of ['frame-pioneer','theme-obsidian','theme-cosmos','frame-premium-orbit','fake'])
    assert.equal((await create('INVALID',item)).status,400);
  const itemId='theme-doom';
  assert.equal((await equip(itemId)).status,403);
  assert.equal((await client.request('/api/cosmetics','POST',{action:'purchase',expectedPrice:0,itemId})).status,403);
  assert.equal((await create('DOOM2026',itemId)).status,200);
  const responses=await Promise.all([redeem(client,' doom2026 '),redeem(client,'DOOM2026')]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  assert.equal((await responses.find(r=>r.ok)!.json()).itemId,itemId);
  assert.equal((await equip(itemId)).status,200);
  assert.equal((await (await client.request('/api/site-theme')).json()).theme,itemId);
  assert.equal((await create('GIFT2',itemId)).status,200);
  assert.equal((await redeem(client,'GIFT2')).status,409);
  assert.equal((await prisma.promoCode.findUniqueOrThrow({where:{code:'GIFT2'}})).redeemedCount,0);
  assert.equal((await create('FRAME26','frame-gold-light')).status,200);
  assert.equal((await redeem(client,'FRAME26')).status,200);
  assert.equal((await equip('frame-gold-light')).status,200);
  assert.equal((await prisma.user.findUniqueOrThrow({where:{id:record.id}})).popcorn,record.popcorn);
  assert.equal(await prisma.cosmeticPurchase.count({where:{userId:record.id,pricePaid:0}}),2);
});
