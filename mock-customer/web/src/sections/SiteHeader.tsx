import { LogOut, User as UserIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { User as Account } from "@/lib/api";
import { NAV } from "@/lib/content";

function SiteHeader({
  user,
  onAccount,
  onLogout,
}: {
  user: Account | null;
  onAccount: () => void;
  onLogout: () => void;
}) {
  return (
    <header className="sticky top-0 z-40 border-b border-border/70 bg-background/85 backdrop-blur">
      <div className="container-page flex h-16 items-center justify-between gap-4">
        <a
          href="#"
          className="font-serif text-xl tracking-tight sm:text-2xl"
          aria-label="Aurum Motors — на главную"
        >
          Aurum Motors
        </a>

        <nav className="hidden items-center gap-7 text-sm text-muted-foreground md:flex">
          {NAV.map((item) => (
            <a
              key={item.title}
              href={item.href}
              className="transition-colors hover:text-foreground"
            >
              {item.title}
            </a>
          ))}
        </nav>

        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={onAccount}
            aria-label={user ? "Открыть аккаунт" : "Войти в аккаунт"}
          >
            <UserIcon />
            <span className="max-w-[7rem] truncate sm:max-w-none">
              {user ? user.full_name || user.email : "Войти"}
            </span>
            {user?.role ? (
              <span className="hidden text-xs text-muted-foreground sm:inline">
                {user.role}
              </span>
            ) : null}
          </Button>

          {user ? (
            <Button
              variant="ghost"
              size="iconSm"
              onClick={onLogout}
              aria-label="Выйти из аккаунта"
              title="Выйти"
            >
              <LogOut />
            </Button>
          ) : null}
        </div>
      </div>

      <nav
        aria-label="Основная навигация"
        className="container-page flex gap-6 overflow-x-auto border-t border-border/70 py-2 text-sm text-muted-foreground md:hidden"
      >
        {NAV.map((item) => (
          <a
            key={item.title}
            href={item.href}
            className="shrink-0 transition-colors hover:text-foreground"
          >
            {item.title}
          </a>
        ))}
      </nav>
    </header>
  );
}

export { SiteHeader };
