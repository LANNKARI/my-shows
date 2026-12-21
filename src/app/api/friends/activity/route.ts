import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/current-user";

export async function GET() {
  const me = await getCurrentUser();
  if (!me) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  // Друзья
  const friendships = await prisma.friendship.findMany({
    where: {
      status: "accepted",
      OR: [{ requesterId: me.id }, { addresseeId: me.id }],
    },
    select: { requesterId: true, addresseeId: true },
  });

  const friendIds = friendships.map((f) =>
    f.requesterId === me.id ? f.addresseeId : f.requesterId,
  );

  if (friendIds.length === 0) return NextResponse.json([]);

  const since = new Date();
  since.setDate(since.getDate() - 30);

  // Личные прогрессы друзей — последние просмотренные серии
  const progresses = await prisma.episodeProgress.findMany({
    where: {
      watched: true,
      watchedAt: { gte: since },
      userShow: { userId: { in: friendIds } },
    },
    orderBy: { watchedAt: "desc" },
    take: 100,
    include: {
      episode: { select: { showId: true, season: true, episode: true } },
      userShow: {
        include: {
          user: {
            select: { id: true, username: true, name: true, avatarUrl: true },
          },
          show: {
            select: {
              id: true,
              name: true,
              posterUrl: true,
              kind: true,
              year: true,
            },
          },
        },
      },
    },
  });

  // Группируем по (user + show)
  const seen = new Set<string>();
  const latest = progresses
    .filter((p) => {
      if (p.episode.showId !== p.userShow.showId) return false;
      const key = `${p.userShow.userId}-${p.userShow.showId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 15);
  if (!latest.length) return NextResponse.json([]);
  const showIds = latest.map((p) => p.userShow.showId);
  // Batch totals and viewer membership without exposing either user's library.
  const [watched, totals, library] = await Promise.all([
    prisma.episodeProgress.groupBy({
      by: ["userShowId"],
      where: {
        watched: true,
        OR: latest.map(({ userShow }) => ({
          userShowId: userShow.id,
          episode: { showId: userShow.showId },
        })),
      },
      _count: true,
    }),
    prisma.episode.groupBy({
      by: ["showId"],
      where: { showId: { in: showIds } },
      _count: true,
    }),
    prisma.userShow.findMany({
      where: { userId: me.id, showId: { in: showIds } },
      select: { showId: true },
    }),
  ]);
  const owned = new Set(library.map((row) => row.showId));
  const activity = latest.map((p) => {
    const watchedCount =
      watched.find((row) => row.userShowId === p.userShow.id)?._count ?? 0;
    const totalCount =
      totals.find((row) => row.showId === p.userShow.showId)?._count ?? 0;
    return {
      inLibrary: owned.has(p.userShow.showId),
      user: p.userShow.user,
      title: p.userShow.show,
      episode: {
        season: p.episode.season,
        episode: p.episode.episode,
        watchedAt: p.watchedAt,
      },
      progress: {
        watched:
          p.userShow.show.kind === "movie"
            ? Math.min(1, watchedCount)
            : watchedCount,
        total:
          p.userShow.show.kind === "movie"
            ? 1
            : Math.max(totalCount, p.userShow.totalEpisodes),
      },
    };
  });
  return NextResponse.json(activity, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
