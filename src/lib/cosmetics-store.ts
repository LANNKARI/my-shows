import { premiumActive } from "./premium";
import { lockWallet, economyDay } from "./popcorn-economy";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  cosmeticItem,
  frameId,
  profileStyleId,
  COSMETICS,
} from "@/lib/cosmetics";
import { summarizeLibrary } from "@/lib/progress";
const userSelect = {
  id: true,
  username: true,
  name: true,
  bio: true,
  avatarUrl: true,
  bannerUrl: true,
  popcorn: true,
  avatarFrame: true,
  profileStyle: true,
  siteTheme: true,
};
export class CosmeticError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function cosmeticsSnapshot(userId: string) {
  const [user, purchases, library] = await prisma.$transaction(
    async (tx) =>
      Promise.all([
        tx.user.findUnique({ where: { id: userId }, select: userSelect }),
        tx.cosmeticPurchase.findMany({
          where: { userId },
          select: { itemId: true, pricePaid: true, purchasedAt: true },
          orderBy: { purchasedAt: "desc" },
        }),
        tx.userShow.findMany({
          where: { userId },
          include: {
            show: { include: { episodes: true } },
            progress: true,
            ratings: true,
          },
        }),
      ]),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (!user) throw new CosmeticError(401, "Войдите в аккаунт");
  const activePremium = await premiumActive(userId);
  const roles = await prisma.userRole.findMany({
    where: {
      userId,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    select: { roleId: true },
  });
  const entitlements = COSMETICS.filter((i) =>
    i.premium
      ? activePremium
      : i.roleId
        ? roles.some((r) => r.roleId === i.roleId)
        : false,
  ).map((i) => i.id);
  const stats = summarizeLibrary(library);
  return {
    user: {
      ...user,
      bannerUrl: activePremium ? user.bannerUrl : null,
      avatarFrame:
        (cosmeticItem(user.avatarFrame)?.premium ||
          cosmeticItem(user.avatarFrame)?.roleId) &&
        !entitlements.includes(user.avatarFrame)
          ? "frame-standard"
          : frameId(user.avatarFrame),
      profileStyle: profileStyleId(user.profileStyle),
    },
    catalog: COSMETICS,
    entitlements,
    purchases,
    stats: {
      moviesCount: stats.completedCount - stats.completedSeriesCount,
      seriesCount: stats.completedSeriesCount,
      ratingsCount: stats.ratingsCount,
      hoursWatched: stats.hoursWatched,
    },
  };
}
export async function mutateCosmetics(userId: string, input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new CosmeticError(400, "Некорректный запрос");
  const body = input as Record<string, unknown>;
  if (
    (body.action !== "purchase" && body.action !== "equip") ||
    typeof body.itemId !== "string" ||
    body.itemId.length > 80 ||
    Object.keys(body).some(
      (key) => !["action", "itemId", "expectedPrice"].includes(key),
    )
  )
    throw new CosmeticError(400, "Некорректный запрос");
  const item = cosmeticItem(body.itemId);
  if (!item) throw new CosmeticError(400, "Предмет не найден");
  if (
    body.action === "purchase" &&
    (typeof body.expectedPrice !== "number" ||
      !Number.isSafeInteger(body.expectedPrice) ||
      body.expectedPrice < 0)
  )
    throw new CosmeticError(400, "Обновите магазин перед покупкой");
  return prisma.$transaction(
    async (tx) => {
      // Serialize this user's purchases, including two different items from two tabs.
      const locked = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
      if (!locked.length) throw new CosmeticError(401, "Войдите в аккаунт");
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: userSelect,
      });
      const purchase = await tx.cosmeticPurchase.findUnique({
        where: { userId_itemId: { userId, itemId: item.id } },
      });
      if (item.promoOnly && (!purchase || body.action === "purchase"))
        throw new CosmeticError(403, "Тема доступна только по промокоду");
      if (item.premium || item.roleId) {
        const allowed = item.premium
          ? await premiumActive(userId, tx)
          : !!(await tx.userRole.findFirst({
              where: {
                userId,
                roleId: item.roleId,
                OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
              },
              select: { roleId: true },
            }));
        if (!allowed)
          throw new CosmeticError(
            403,
            item.premium
              ? "Нужна активная подписка Premium"
              : "Нужна роль «Первопроходец»",
          );
        if (body.action === "purchase")
          throw new CosmeticError(
            400,
            "Это оформление применяется без отдельной покупки",
          );
      }
      if (body.action === "purchase") {
        if (!item.price)
          throw new CosmeticError(
            400,
            "Бесплатное оформление можно выбрать сразу",
          );
        if (purchase)
          return {
            success: true,
            alreadyOwned: true,
            itemId: item.id,
            user,
            purchase,
          };
        if (body.expectedPrice !== item.price)
          throw new CosmeticError(
            409,
            "Цена изменилась. Обновите магазин и подтвердите новую стоимость.",
          );
        await lockWallet(tx, userId);
        const charged = await tx.user.updateMany({
          where: { id: userId, popcorn: { gte: item.price } },
          data: { popcorn: { decrement: item.price } },
        });
        if (!charged.count)
          throw new CosmeticError(
            409,
            "Не хватает попкорна. Баланс мог измениться в другой вкладке.",
          );
        await tx.popcornEntry.create({
          data: {
            userId,
            eventKey: `purchase:${item.id}`,
            category: "purchase",
            amount: -item.price,
            reason: `Покупка: ${item.name}`,
            day: economyDay(),
          },
        });
        const created = await tx.cosmeticPurchase.create({
          data: { userId, itemId: item.id, pricePaid: item.price },
        });
        return {
          success: true,
          alreadyOwned: false,
          itemId: item.id,
          user: { ...user, popcorn: user.popcorn - item.price },
          purchase: created,
        };
      }
      if (item.price > 0 && !purchase)
        throw new CosmeticError(403, "Сначала приобретите этот предмет");
      const selected = await tx.user.update({
        where: { id: userId },
        data:
          item.kind === "frame"
            ? { avatarFrame: item.id }
            : item.kind === "profile"
              ? { profileStyle: item.id }
              : { siteTheme: item.id },
        select: userSelect,
      });
      return { success: true, itemId: item.id, user: selected };
    },
    { timeout: 10000 },
  );
}
