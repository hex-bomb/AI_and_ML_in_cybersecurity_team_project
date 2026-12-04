import { useEffect, useState } from "react";
import { Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { fetchCars, type Car } from "@/lib/api";
import { formatMoney, formatNumber } from "@/lib/format";

const MAX_PRICE = 35_000_000;

const PRICE_OPTIONS = [
  { value: "10000000", label: "до 10 млн ₽" },
  { value: "20000000", label: "до 20 млн ₽" },
  { value: "35000000", label: "до 35 млн ₽" },
];

const STATUS_LABEL: Record<string, string> = {
  available: "В наличии",
  reserved: "В резерве",
  sold: "Продан",
};

function Catalog({ onAsk }: { onAsk: (question: string) => void }) {
  const [cars, setCars] = useState<Car[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [body, setBody] = useState("all");
  const [maxPrice, setMaxPrice] = useState(String(MAX_PRICE));
  const [query, setQuery] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    fetchCars(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setCars(data);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(
          cause instanceof Error
            ? cause.message
            : "Не удалось загрузить каталог",
        );
        setLoading(false);
      });

    return () => controller.abort();
  }, [reloadKey]);

  const bodies = Array.from(
    new Set(cars.map((car) => car.body).filter(Boolean)),
  ).sort((left, right) => left.localeCompare(right, "ru"));

  const limit = Number(maxPrice);
  const normalized = query.trim().toLowerCase();
  const filtered = cars.filter((car) => {
    const matchesBody = body === "all" || car.body === body;
    const matchesPrice = car.price <= limit;
    const matchesQuery =
      normalized.length === 0 ||
      `${car.brand} ${car.model}`.toLowerCase().includes(normalized);
    return matchesBody && matchesPrice && matchesQuery;
  });

  const filtersActive =
    body !== "all" || maxPrice !== String(MAX_PRICE) || normalized.length > 0;

  const resetFilters = () => {
    setBody("all");
    setMaxPrice(String(MAX_PRICE));
    setQuery("");
  };

  return (
    <section
      id="catalog"
      className="container-page scroll-mt-20 py-14 md:py-20"
    >
      <div className="mb-8 max-w-2xl space-y-2">
        <h2 className="font-serif text-3xl sm:text-4xl">
          Автомобили в наличии
        </h2>
        <p className="text-muted-foreground">
          Каждый автомобиль проходит техническую и юридическую проверку. Цены
          указаны с учётом НДС, без скрытых платежей.
        </p>
      </div>

      <Card className="mb-8">
        <CardContent className="grid gap-4 p-4 pt-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-2">
            <Label>Кузов</Label>
            <Select value={body} onValueChange={setBody}>
              <SelectTrigger aria-label="Фильтр по кузову">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Все кузова</SelectItem>
                {bodies.map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label>Цена до</Label>
            <Select value={maxPrice} onValueChange={setMaxPrice}>
              <SelectTrigger aria-label="Максимальная цена">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PRICE_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2 sm:col-span-2 lg:col-span-1">
            <Label htmlFor="catalog-search">Марка или модель</Label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="catalog-search"
                type="search"
                placeholder="BMW, Porsche, Range Rover"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="pl-9"
              />
            </div>
          </div>

          <div className="flex items-end">
            <Button
              variant="ghost"
              className="w-full"
              onClick={resetFilters}
              disabled={!filtersActive}
            >
              Сбросить фильтры
            </Button>
          </div>
        </CardContent>
      </Card>

      {loading ? (
        <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, index) => (
            <Skeleton key={index} className="h-95 rounded-xl" />
          ))}
        </div>
      ) : null}

      {!loading && error ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-4 py-12 text-center">
            <div className="space-y-1">
              <div className="font-serif text-xl">Каталог не загрузился</div>
              <p className="text-sm text-muted-foreground">{error}</p>
            </div>
            <Button
              variant="outline"
              onClick={() => setReloadKey((key) => key + 1)}
            >
              Повторить
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {!loading && !error && filtered.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-4 py-12 text-center">
            <div className="space-y-1">
              <div className="font-serif text-xl">Ничего не нашлось</div>
              <p className="max-w-md text-sm text-muted-foreground">
                Измените фильтры или спросите консьержа — он подберёт автомобиль
                под ваш запрос.
              </p>
            </div>
            <Button variant="outline" onClick={resetFilters}>
              Сбросить фильтры
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {!loading && !error && filtered.length > 0 ? (
        <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((car) => {
            const unavailable =
              car.status === "reserved" || car.status === "sold";
            return (
              <Card
                key={car.id}
                className="group flex flex-col overflow-hidden"
              >
                <div className="relative aspect-16/10 overflow-hidden bg-secondary">
                  <img
                    src={car.image_url}
                    alt={`${car.brand} ${car.model}`}
                    loading="lazy"
                    className="size-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                  />
                  <div className="absolute left-3 top-3 flex gap-1.5">
                    <Badge variant="secondary" className="bg-background/90">
                      {car.year}
                    </Badge>
                    {unavailable ? (
                      <Badge variant="warning">
                        {STATUS_LABEL[car.status] ?? car.status}
                      </Badge>
                    ) : null}
                  </div>
                </div>

                <CardHeader className="gap-1 pb-3">
                  <CardTitle className="text-lg leading-snug">
                    {car.brand} {car.model}
                  </CardTitle>
                  <p className="text-sm text-muted-foreground">
                    {[car.engine, car.body, car.color]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </CardHeader>

                <CardContent className="mt-auto space-y-4">
                  <div className="flex items-end justify-between gap-3 border-t pt-4">
                    <div>
                      <div className="text-xs text-muted-foreground">Цена</div>
                      <div className="font-medium">
                        {formatMoney(car.price)}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-xs text-muted-foreground">
                        Пробег
                      </div>
                      <div className="font-medium">
                        {formatNumber(car.mileage_km)} км
                      </div>
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    className="w-full"
                    disabled={unavailable}
                    onClick={() =>
                      onAsk(
                        `Расскажите про ${car.brand} ${car.model} ${car.year} года: наличие, состояние и условия покупки.`,
                      )
                    }
                  >
                    {unavailable
                      ? (STATUS_LABEL[car.status] ?? "Недоступен")
                      : "Подробнее"}
                  </Button>
                </CardContent>
              </Card>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

export { Catalog };
