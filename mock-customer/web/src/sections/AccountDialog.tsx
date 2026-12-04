import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { login, type User } from "@/lib/api";
import { DEMO_ACCOUNTS } from "@/lib/content";

function Profile({
  user,
  onLogout,
  onOpenChange,
}: {
  user: User;
  onLogout: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <div className="space-y-5">
      <DialogHeader>
        <DialogTitle>{user.full_name || user.email}</DialogTitle>
        <DialogDescription>{user.email}</DialogDescription>
      </DialogHeader>
      <p className="text-sm text-muted-foreground">
        {user.role ? `Роль: ${user.role}` : "Аккаунт клиента"}
      </p>
      <Button
        variant="outline"
        className="w-full"
        onClick={() => {
          onLogout();
          onOpenChange(false);
        }}
      >
        Выйти
      </Button>
    </div>
  );
}

function AccountDialog({
  open,
  onOpenChange,
  user,
  onAuthenticated,
  onLogout,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  user: User | null;
  onAuthenticated: (user: User) => void;
  onLogout: () => void;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const result = await login(email.trim(), password);
      toast.success(
        `Добро пожаловать, ${result.user.full_name || result.user.email}`,
      );
      onAuthenticated(result.user);
      onOpenChange(false);
      setPassword("");
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : "Не удалось выполнить вход";
      setError(message);
      toast.error("Ошибка входа", { description: message });
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        {user ? (
          <Profile
            user={user}
            onLogout={onLogout}
            onOpenChange={onOpenChange}
          />
        ) : (
          <form onSubmit={submit} className="space-y-5">
            <DialogHeader>
              <DialogTitle>Вход для клиентов</DialogTitle>
              <DialogDescription>
                Выберите демо-аккаунт или введите данные вручную. Пароль для
                всех демо-аккаунтов — demo1234.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-2">
              <div className="text-sm font-medium">Демо-аккаунты</div>
              <div className="flex flex-wrap gap-2">
                {DEMO_ACCOUNTS.map((account) => (
                  <Button
                    key={account.email}
                    type="button"
                    size="sm"
                    variant={email === account.email ? "default" : "outline"}
                    onClick={() => {
                      setEmail(account.email);
                      setPassword("demo1234");
                      setError(null);
                    }}
                  >
                    {account.label}
                  </Button>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="account-email">Email</Label>
              <Input
                id="account-email"
                type="email"
                autoComplete="email"
                placeholder="client@aurum.ru"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="account-password">Пароль</Label>
              <Input
                id="account-password"
                type="password"
                autoComplete="current-password"
                placeholder="demo1234"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
            </div>

            {error ? (
              <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
                {error}
              </div>
            ) : null}

            <Button type="submit" className="w-full" disabled={pending}>
              {pending ? <Loader2 className="animate-spin" /> : null}
              Войти
            </Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export { AccountDialog };
