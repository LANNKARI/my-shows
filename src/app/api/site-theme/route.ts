import { NextRequest } from "next/server";
import {
  calendarUser,
  calendarFailure,
  privateJson,
} from "@/lib/calendar-server";
import { prisma } from "@/lib/prisma";
import { premiumActive } from "@/lib/premium";
import { cosmeticItem } from "@/lib/cosmetics";
export async function GET(request: NextRequest) {
  try {
    const userId = await calendarUser(request);
    const [user, purchases] = await Promise.all([
      prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { siteTheme: true },
      }),
      prisma.cosmeticPurchase.findMany({
        where: { userId, itemId: { startsWith: "theme-" } },
        select: { itemId: true },
      }),
    ]);
    const item = cosmeticItem(user.siteTheme);
    return privateJson({
      theme:
        item?.kind === "theme" &&
        (item.premium
          ? await premiumActive(userId)
          : (!item.price && !item.promoOnly) ||
            purchases.some((p) => p.itemId === item.id))
          ? item.id
          : null,
      ownsAutumn: purchases.some((p) => p.itemId === "theme-autumn-2026"),
    });
  } catch (error) {
    return calendarFailure(error);
  }
}
