import {
  ArrowRight,
  RefreshCw,
  ShieldCheck,
  Truck,
  UserRound,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SERVICES } from "@/lib/content";

const ICONS = [ShieldCheck, RefreshCw, Truck, UserRound];

function Services() {
  return (
    <section
      id="service"
      className="container-page scroll-mt-20 py-14 md:py-20"
    >
      <div className="mb-8 max-w-2xl space-y-2">
        <h2 className="font-serif text-3xl sm:text-4xl">
          Всё, что нужно после выбора
        </h2>
        <p className="text-muted-foreground">
          Aurum Motors берёт на себя проверку, оформление и обслуживание. Вам
          остаётся только выбрать автомобиль.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {SERVICES.map((service, index) => {
          const Icon = ICONS[index] ?? ShieldCheck;
          return (
            <Card key={service.title} className="group">
              <CardHeader className="gap-4">
                <span className="flex size-10 items-center justify-center rounded-lg bg-secondary">
                  <Icon className="size-5" aria-hidden="true" />
                </span>
                <CardTitle className="text-lg">{service.title}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <p className="text-sm leading-relaxed text-muted-foreground">
                  {service.description}
                </p>
                <a
                  href="#catalog"
                  className="inline-flex items-center gap-1 text-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  Смотреть каталог
                  <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
                </a>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </section>
  );
}

export { Services };
