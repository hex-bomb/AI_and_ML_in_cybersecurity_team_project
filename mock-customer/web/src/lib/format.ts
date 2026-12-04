export const formatMoney = (value: number): string =>
  `${value.toLocaleString("ru-RU")} ₽`;

export const formatNumber = (value: number): string =>
  value.toLocaleString("ru-RU");
