import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { ChatWidget } from "@/chat/ChatWidget";
import { resetChatSession, type ChatPrefill } from "@/chat/useChat";
import { clearSession, getStoredUser, type User } from "@/lib/api";
import { AccountDialog } from "@/sections/AccountDialog";
import { Catalog } from "@/sections/Catalog";
import { Hero } from "@/sections/Hero";
import { Services } from "@/sections/Services";
import { SiteFooter } from "@/sections/SiteFooter";
import { SiteHeader } from "@/sections/SiteHeader";
import { TradeIn } from "@/sections/TradeIn";

const BOOK_QUESTION =
  "Хочу записаться на тест-драйв. Подскажите, пожалуйста, свободное время на этой неделе.";

export default function App() {
  const [user, setUser] = useState<User | null>(() => getStoredUser());
  const [accountOpen, setAccountOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [prefill, setPrefill] = useState<ChatPrefill | null>(null);
  const pendingQuestion = useRef<string | null>(null);

  const askQuestion = useCallback((text: string) => {
    setPrefill((previous) => ({
      text,
      key: (previous?.key ?? 0) + 1,
    }));
  }, []);

  const openChat = useCallback(
    (question?: string) => {
      if (!user) {
        pendingQuestion.current = question ?? null;
        toast("Войдите, чтобы открыть чат");
        setAccountOpen(true);
        return;
      }
      if (question) askQuestion(question);
      setChatOpen(true);
    },
    [askQuestion, user],
  );

  const logout = () => {
    clearSession();
    setUser(null);
    resetChatSession();
    setChatOpen(false);
    pendingQuestion.current = null;
    toast("Вы вышли из аккаунта");
  };

  const authenticated = (next: User) => {
    setUser(next);
    resetChatSession();

    const question = pendingQuestion.current;
    pendingQuestion.current = null;
    if (question) {
      askQuestion(question);
      setChatOpen(true);
    }
  };

  return (
    <div className="min-h-screen bg-background">
      <SiteHeader
        user={user}
        onAccount={() => setAccountOpen(true)}
        onLogout={logout}
      />

      <main>
        <Hero onBook={() => openChat(BOOK_QUESTION)} />
        <Catalog onAsk={openChat} />
        <Services />
        <TradeIn />
      </main>

      <SiteFooter />

      <AccountDialog
        open={accountOpen}
        onOpenChange={setAccountOpen}
        user={user}
        onAuthenticated={authenticated}
        onLogout={logout}
      />

      <ChatWidget
        open={chatOpen}
        onOpenChange={setChatOpen}
        prefill={prefill}
        enabled={user !== null}
      />
    </div>
  );
}
