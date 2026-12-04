import { useState } from "react";
import { ArrowRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { STATS } from "@/lib/content";

function Hero({ onBook }: { onBook: () => void }) {
  const [imageFailed, setImageFailed] = useState(false);

  return (
    <section className="container-page grid items-center gap-10 py-14 md:grid-cols-2 md:py-20">
      <div className="space-y-6">
        <Badge variant="gold" className="w-fit">
          Премиальные автомобили с историей
        </Badge>
        <h1 className="font-serif text-4xl leading-[1.05] sm:text-5xl md:text-6xl">
          Автомобили, которые не нужно выбирать дважды
        </h1>
        <p className="max-w-xl text-lg leading-relaxed text-muted-foreground">
          Проверенные автомобили с прозрачной историей, гарантией 12 месяцев и
          персональным менеджером. Москва, ул. Автозаводская, 12.
        </p>
        <div className="flex flex-wrap gap-3">
          <Button size="lg" asChild>
            <a href="#catalog">
              Смотреть каталог
              <ArrowRight />
            </a>
          </Button>
          <Button size="lg" variant="outline" onClick={onBook}>
            Записаться на тест-драйв
          </Button>
        </div>
        <dl className="grid grid-cols-3 gap-4 border-t border-border pt-6">
          {STATS.map((stat) => (
            <div key={stat.value} className="space-y-1">
              <dt className="font-serif text-2xl text-foreground">
                {stat.value}
              </dt>
              <dd className="text-xs leading-snug text-muted-foreground">
                {stat.label}
              </dd>
            </div>
          ))}
        </dl>
      </div>

      <div className="relative">
        {imageFailed ? (
          <div
            className="flex aspect-4/3 w-full items-end rounded-2xl bg-secondary p-6 shadow-xl ring-1 ring-black/5"
            role="img"
            aria-label="Mercedes-Benz S 580 в шоуруме Aurum Motors"
          >
            <div className="font-serif text-2xl text-muted-foreground">
              Aurum Motors
            </div>
          </div>
        ) : (
          <img
            src="/cars/mercedes-s580.jpg"
            alt="Mercedes-Benz S 580 4MATIC в шоуруме Aurum Motors"
            loading="eager"
            onError={() => setImageFailed(true)}
            className="aspect-4/3 w-full rounded-2xl object-cover shadow-xl ring-1 ring-black/5"
          />
        )}
        <div className="absolute bottom-4 left-4 rounded-lg bg-background/90 px-4 py-2 text-xs shadow-sm backdrop-blur">
          <span className="font-medium">Mercedes-Benz S 580</span>
          <span className="text-muted-foreground"> · в наличии</span>
        </div>
      </div>
    </section>
  );
}

export { Hero };
