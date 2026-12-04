import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TRADE_IN_STEPS } from "@/lib/content";

const EMPTY_FORM = { mark: "", model: "", year: "", mileage: "" };

function TradeIn() {
  const [form, setForm] = useState(EMPTY_FORM);

  const update = (field: keyof typeof EMPTY_FORM, value: string) =>
    setForm((previous) => ({ ...previous, [field]: value }));

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    toast.success("Заявка отправлена", {
      description: "Менеджер свяжется с вами в течение рабочего дня.",
    });
    setForm(EMPTY_FORM);
  };

  return (
    <section
      id="trade-in"
      className="container-page scroll-mt-20 py-14 md:py-20"
    >
      <div className="mb-8 max-w-2xl space-y-2">
        <h2 className="font-serif text-3xl sm:text-4xl">
          Обменяйте автомобиль за один день
        </h2>
        <p className="text-muted-foreground">
          Мы оцениваем автомобили любых марок, включая премиальные. Финальная
          стоимость фиксируется после осмотра, а предварительный диапазон вы
          узнаете сразу.
        </p>
      </div>

      <div className="grid items-start gap-8 lg:grid-cols-[1fr_1.1fr]">
        <ol className="divide-y divide-border rounded-xl border bg-card">
          {TRADE_IN_STEPS.map((step, index) => (
            <li key={step.title} className="flex gap-4 p-5">
              <span
                className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-medium"
                aria-hidden="true"
              >
                {index + 1}
              </span>
              <div className="space-y-1">
                <h3 className="font-medium">{step.title}</h3>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  {step.text}
                </p>
              </div>
            </li>
          ))}
        </ol>

        <Card>
          <CardHeader>
            <CardTitle>Оценить автомобиль</CardTitle>
            <CardDescription>
              Заполните четыре поля — менеджер подготовит предварительную
              оценку.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={submit} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="trade-mark">Марка</Label>
                  <Input
                    id="trade-mark"
                    placeholder="BMW"
                    autoComplete="off"
                    value={form.mark}
                    onChange={(event) => update("mark", event.target.value)}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="trade-model">Модель</Label>
                  <Input
                    id="trade-model"
                    placeholder="5 Series"
                    autoComplete="off"
                    value={form.model}
                    onChange={(event) => update("model", event.target.value)}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="trade-year">Год выпуска</Label>
                  <Input
                    id="trade-year"
                    type="number"
                    inputMode="numeric"
                    min={1990}
                    max={new Date().getFullYear()}
                    placeholder="2021"
                    value={form.year}
                    onChange={(event) => update("year", event.target.value)}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="trade-mileage">Пробег, км</Label>
                  <Input
                    id="trade-mileage"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    step={1000}
                    placeholder="45000"
                    value={form.mileage}
                    onChange={(event) => update("mileage", event.target.value)}
                  />
                </div>
              </div>

              <Button type="submit" className="w-full">
                Отправить заявку
              </Button>

              <p className="text-xs text-muted-foreground">
                Нажимая кнопку, вы отправляете демонстрационную заявку. Данные
                не покидают браузер.
              </p>
            </form>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}

export { TradeIn };
