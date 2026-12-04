import { Separator } from "@/components/ui/separator";
import { NAV } from "@/lib/content";

function SiteFooter() {
  return (
    <footer
      id="contacts"
      className="scroll-mt-20 border-t border-border bg-secondary/40"
    >
      <div className="container-page py-12">
        <div className="grid gap-10 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-2">
            <div className="font-serif text-xl">Aurum Motors</div>
            <p className="max-w-xs text-sm leading-relaxed text-muted-foreground">
              Премиальные автомобили с прозрачной историей, гарантией и
              персональным сервисом.
            </p>
          </div>

          <nav aria-label="Навигация в подвале" className="space-y-2">
            <h2 className="text-sm font-medium">Навигация</h2>
            {NAV.map((item) => (
              <a
                key={item.title}
                href={item.href}
                className="block text-sm text-muted-foreground transition-colors hover:text-foreground"
              >
                {item.title}
              </a>
            ))}
          </nav>

          <div className="space-y-2">
            <h2 className="text-sm font-medium">Контакты</h2>
            <a
              href="tel:+74957771010"
              className="block text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              +7 495 777-10-10
            </a>
            <a
              href="mailto:sales@aurum.ru"
              className="block text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              sales@aurum.ru
            </a>
            <p className="text-sm text-muted-foreground">
              Москва, ул. Автозаводская, 12
            </p>
          </div>

          <div className="space-y-2">
            <h2 className="text-sm font-medium">Режим работы</h2>
            <p className="text-sm text-muted-foreground">
              Ежедневно 10:00–21:00
            </p>
          </div>
        </div>

        <Separator className="my-8" />

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            © {new Date().getFullYear()} ООО «Аурум Моторс». Все права защищены.
          </span>
          <span>Информация на сайте не является публичной офертой.</span>
        </div>
      </div>
    </footer>
  );
}

export { SiteFooter };
