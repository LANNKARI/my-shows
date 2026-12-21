"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import CosmeticAvatar from "@/components/CosmeticAvatar";
import { AccountName } from "@/components/AccountAccess";
import { tmdbImageUrl } from "@/lib/tmdb-image";
import "./friends.css";

type Relation = "friends" | "pending_sent" | "pending_received" | "none";
type Person = {
  id: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  friendshipStatus?: Relation;
};
type Connections = {
  friends: Person[];
  incomingRequests: { user: Person }[];
  outgoingRequests: { user: Person }[];
};
type Activity = {
  user: Person;
  title: {
    id: number;
    name: string;
    posterUrl: string | null;
    kind: string;
    year?: string;
  };
  episode: { season: number; episode: number; watchedAt: string };
  progress: { watched: number; total: number };
  inLibrary: boolean;
};
const paths = {
  search: "M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0",
  add: "M15 20v-1a6 6 0 0 0-12 0v1M9 4a4 4 0 1 0 0 8 4 4 0 1 0 0-8M19 8v6M16 11h6",
  pulse: "M2 12h5l4-9 4 18 3-9h4",
  plus: "M12 5v14M5 12h14",
  check: "M4 13l5 5L20 6",
};
function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

function useList<T>(
  url: string,
  version: number,
  delay = 0,
): { data?: T; error?: string } {
  const [result, setResult] = useState<{
    url: string;
    data?: T;
    error?: string;
  }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(url, {
          cache: "no-store",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15000),
          ]),
        });
        if (!response.ok) throw Error(String(response.status));
        const data = await response.json();
        if (!controller.signal.aborted) setResult({ url, data });
      } catch (e) {
        if (!controller.signal.aborted)
          setResult({
            url,
            error:
              e instanceof Error && e.message === "401"
                ? "Войдите в аккаунт"
                : "Не удалось загрузить данные",
          });
      }
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url, version, delay]);
  return result?.url === url ? result : {};
}
function Profile({
  person: p,
  compact = false,
}: {
  person: Person;
  compact?: boolean;
}) {
  return (
    <Link className="fr-person" href={`/u/${encodeURIComponent(p.username)}`}>
      <CosmeticAvatar
        userId={p.id}
        name={p.name || p.username}
        src={p.avatarUrl}
        size={compact ? 26 : 44}
      />
      <span>
        <b>
          <AccountName userId={p.id}>{p.name || p.username}</AccountName>
        </b>
        {compact ? <small> посмотрел</small> : <small>@{p.username}</small>}
      </span>
    </Link>
  );
}
function Search({
  value,
  change,
  label,
}: {
  value: string;
  change: (s: string) => void;
  label: string;
}) {
  return (
    <label className="fr-input">
      <Icon name="search" />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => change(event.target.value)}
      />
    </label>
  );
}
function relativeTime(value: string) {
  const date = new Date(value),
    minutes = Math.floor((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return "Только что";
  if (minutes < 60) return `${minutes} мин назад`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} ч назад`;
  return date.toLocaleString("ru-RU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}
function Feed({ version, retry }: { version: number; retry: () => void }) {
  const { data, error } = useList<Activity[]>("/api/friends/activity", version);
  const [saving, setSaving] = useState<number | null>(null);
  const [added, setAdded] = useState<number[]>([]);
  const [notice, setNotice] = useState("");
  const lock = useRef(false);
  async function plan(title: Activity["title"]) {
    if (lock.current) return;
    lock.current = true;
    setSaving(title.id);
    setNotice("");
    try {
      const response = await fetch("/api/user-shows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          showId: title.id,
          status: "planned",
          onlyIfMissing: true,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw Error();
      const result = await response.json();
      setAdded((old) => [...old, title.id]);
      setNotice(
        result.item.status === "planned"
          ? `«${title.name}» добавлено в планы`
          : "Уже в библиотеке",
      );
      window.dispatchEvent(new Event("user-shows-updated"));
    } catch {
      setNotice("Не удалось добавить в планы. Попробуйте ещё раз.");
    } finally {
      lock.current = false;
      setSaving(null);
    }
  }
  return (
    <section className="fr-feed">
      <h2>
        <Icon name="pulse" />
        Активность друзей
      </h2>
      {notice && <p role="status">{notice}</p>}
      {error ? (
        <button onClick={retry}>{error} · Повторить</button>
      ) : !data ? (
        <p>Загрузка…</p>
      ) : !data.length ? (
        <p className="fr-panel">
          Здесь появятся просмотры друзей за последние 30 дней.
        </p>
      ) : (
        data.map(({ user, title, progress, episode, inLibrary }) => {
          const movie = title.kind === "movie",
            href = `/show/${title.id}?type=${movie ? "movie" : "tv"}`,
            owned = inLibrary || added.includes(title.id);
          return (
            <article className="fr-panel" key={user.id + ":" + title.id}>
              <Link
                className="fr-cover"
                href={href}
                aria-label={`Карточка «${title.name}»`}
              >
                {title.posterUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={tmdbImageUrl(title.posterUrl)}
                    alt=""
                    loading="lazy"
                  />
                ) : (
                  "▶"
                )}
              </Link>
              <div className="fr-detail">
                <div className="fr-by">
                  <Profile person={user} compact />
                  <time dateTime={episode.watchedAt}>
                    {relativeTime(episode.watchedAt)}
                  </time>
                </div>
                <h3>
                  <Link href={href}>{title.name}</Link>
                </h3>
                <span>
                  {movie
                    ? ["Фильм", title.year].filter(Boolean).join(" · ")
                    : `${episode.season} сезон · ${episode.episode} серия`}
                </span>
                <div className="fr-progress">
                  {movie ? (
                    <b>✓ Просмотрено</b>
                  ) : (
                    <>
                      <progress
                        aria-label="Прогресс просмотра"
                        value={progress.watched}
                        max={progress.total || 1}
                      />
                      {progress.watched} из {progress.total} серий
                    </>
                  )}
                </div>
              </div>
              {owned ? (
                <Link
                  className="fr-square"
                  href={`/library/${title.id}`}
                  aria-label={`Открыть трекер «${title.name}»`}
                  title="В библиотеке · Открыть трекер"
                >
                  <Icon name="check" />
                </Link>
              ) : (
                <button
                  className="fr-square"
                  aria-label={`Добавить «${title.name}» в планы`}
                  title="Добавить в планы"
                  disabled={saving !== null}
                  onClick={() => void plan(title)}
                >
                  {saving === title.id ? "…" : <Icon name="plus" />}
                </button>
              )}
            </article>
          );
        })
      )}
    </section>
  );
}

export default function FriendsPage() {
  const [tab, setTab] = useState(0),
    [filter, setFilter] = useState(""),
    [query, setQuery] = useState(""),
    [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [menu, setMenu] = useState(""),
    [remove, setRemove] = useState<Person | null>(null);
  const lock = useRef(false),
    dialog = useRef<HTMLDialogElement>(null);
  const clean = (s: string) => s.trim().replace(/^@+/, "").toLowerCase();
  const { data, error: loadError } = useList<Connections>(
    "/api/friendships",
    version,
  );
  const search = useList<Person[]>(
    clean(query)
      ? "/api/users/search?q=" + encodeURIComponent(clean(query))
      : "",
    version,
    300,
  );
  const friends = data?.friends ?? [],
    incoming = data?.incomingRequests ?? [],
    sent = data?.outgoingRequests ?? [];
  const matches = friends.filter((p) =>
    [p.username, p.name].some((s) => s?.toLowerCase().includes(clean(filter))),
  );
  const refresh = () => setVersion((v) => v + 1);
  useEffect(() => {
    window.addEventListener("friends-updated", refresh);
    return () => window.removeEventListener("friends-updated", refresh);
  }, []);
  useEffect(() => {
    if (!menu) return;
    function outside(e: Event) {
      if (!(e.target instanceof Element && e.target.closest(".fr-more")))
        setMenu("");
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape") setMenu("");
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [menu]);
  async function change(
    p: Person,
    action: "accept" | "request" | "delete",
    relation: Relation,
  ) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const deleting = action === "delete";
      const response = await fetch(
        "/api/friendships" +
          (deleting
            ? `?userId=${encodeURIComponent(p.id)}&relation=${relation}`
            : ""),
        {
          method: deleting ? "DELETE" : "POST",
          headers: { "Content-Type": "application/json" },
          body: deleting
            ? undefined
            : JSON.stringify({ targetUserId: p.id, action }),
          signal: AbortSignal.timeout(15000),
        },
      );
      if (!response.ok) {
        if (response.status === 409) {
          refresh();
          setError("Статус изменился. Список обновляется.");
          return;
        }
        throw Error();
      }
      if (remove) dialog.current?.close();
      window.dispatchEvent(new Event("notifications-updated"));
      window.dispatchEvent(new Event("friends-updated"));
    } catch {
      setError("Не удалось обновить список. Повторите попытку.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function row(p: Person, status: Relation = "none", overview = false) {
    let controls: ReactNode;
    if (status === "friends")
      controls = overview ? (
        <div className="fr-more">
          <button
            aria-expanded={menu === p.id}
            aria-label={`Действия с @${p.username}`}
            onClick={() => setMenu(menu === p.id ? "" : p.id)}
          >
            •••
          </button>
          {menu === p.id && (
            <button
              className="fr-pop"
              onClick={() => {
                setMenu("");
                setRemove(p);
                setError("");
                dialog.current?.showModal();
              }}
            >
              Удалить из друзей
            </button>
          )}
        </div>
      ) : (
        <small>В друзьях</small>
      );
    else if (status === "pending_sent")
      controls = (
        <button onClick={() => void change(p, "delete", status)}>
          Отменить заявку
        </button>
      );
    else if (status === "pending_received")
      controls = (
        <>
          <button
            className="fr-main"
            onClick={() => void change(p, "accept", status)}
          >
            Принять
          </button>
          <button onClick={() => void change(p, "delete", status)}>
            Отклонить
          </button>
        </>
      );
    else
      controls = (
        <button
          className="fr-main"
          onClick={() => void change(p, "request", status)}
        >
          Добавить
        </button>
      );
    return (
      <div key={p.id} className="fr-row">
        <Profile person={p} />
        <fieldset disabled={busy}>{controls}</fieldset>
      </div>
    );
  }
  const tabs = ["Обзор", "Заявки", "Отправленные"];
  const list = tab === 1 ? incoming : sent;
  return (
    <div className="friends-page">
      <div className="fr-top">
        <h1>Друзья</h1>
        <button
          className="fr-main"
          onClick={() => {
            setError("");
            dialog.current?.showModal();
            dialog.current?.querySelector("input")?.focus();
          }}
        >
          <Icon name="add" />
          Найти друзей
        </button>
      </div>
      <nav aria-label="Разделы друзей">
        {tabs.map((name, i) => (
          <button
            key={name}
            aria-pressed={i === tab}
            onClick={() => {
              setTab(i);
              setMenu("");
              setError("");
            }}
          >
            {name}
            {i === 1 && incoming.length > 0 && <sup>{incoming.length}</sup>}
          </button>
        ))}
      </nav>
      {error && <p role="alert">{error}</p>}
      {loadError ? (
        <button onClick={refresh}>{loadError} · Повторить</button>
      ) : !data ? (
        <p>Загрузка…</p>
      ) : tab === 0 ? (
        <div className="fr-grid">
          <aside className="fr-panel">
            <h2>
              Мои друзья <sup>{friends.length}</sup>
            </h2>
            <Search
              label="Поиск среди друзей"
              value={filter}
              change={setFilter}
            />
            <div className="fr-list">
              {matches.map((p) => row(p, "friends", true))}
            </div>
            {!matches.length && (
              <p>
                {friends.length
                  ? "Никого не нашли"
                  : "Нажмите «Найти друзей», чтобы отправить первую заявку."}
              </p>
            )}
          </aside>
          <Feed version={version} retry={refresh} />
        </div>
      ) : (
        <section className="fr-panel">
          {list.length ? (
            list.map(({ user }) =>
              row(user, tab === 1 ? "pending_received" : "pending_sent"),
            )
          ) : (
            <p>
              {tab === 1 ? "Нет входящих заявок" : "Нет отправленных заявок"}
            </p>
          )}
        </section>
      )}
      <dialog
        ref={dialog}
        aria-labelledby="fr-title"
        onClose={() => {
          setRemove(null);
          setQuery("");
          setError("");
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) dialog.current?.close();
        }}
      >
        <div className="fr-modal">
          <div className="fr-top">
            <h2 id="fr-title">
              {remove ? "Удалить из друзей?" : "Найти друзей"}
            </h2>
            <button
              aria-label="Закрыть"
              onClick={() => dialog.current?.close()}
            >
              ✕
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
          {remove ? (
            <>
              <Profile person={remove} />
              <fieldset disabled={busy}>
                <button onClick={() => dialog.current?.close()}>Отмена</button>
                <button
                  onClick={() => void change(remove, "delete", "friends")}
                >
                  Удалить
                </button>
              </fieldset>
            </>
          ) : (
            <>
              <Search
                label="Введите имя или @username..."
                value={query}
                change={setQuery}
              />
              {clean(query) &&
                (search.error ? (
                  <button onClick={refresh}>{search.error} · Повторить</button>
                ) : !search.data ? (
                  <p>Поиск…</p>
                ) : search.data.length ? (
                  search.data.map((p) => row(p, p.friendshipStatus))
                ) : (
                  <p>Никого не нашли</p>
                ))}
            </>
          )}
        </div>
      </dialog>
    </div>
  );
}
