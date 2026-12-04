declare global {
  interface Window {
    __AURUM__?: { botUrl?: string };
  }
}

const apiBase = "";

export const botUrl = window.__AURUM__?.botUrl ?? "http://localhost:8083";

const TOKEN_KEY = "aurum.token";
const USER_KEY = "aurum.user";

export interface Car {
  id: number;
  brand: string;
  model: string;
  year: number;
  price: number;
  mileage_km: number;
  color: string;
  body: string;
  engine: string;
  image_url: string;
  status: string;
}

export interface User {
  id?: string;
  email: string;
  full_name?: string;
  role?: string;
}

interface LoginResponse {
  access_token: string;
  user: User;
}

export const getToken = (): string | null => localStorage.getItem(TOKEN_KEY);

export const getStoredUser = (): User | null => {
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as User;
  } catch {
    return null;
  }
};

export const clearSession = (): void => {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
};

const readError = async (response: Response): Promise<string> => {
  if (response.status === 401)
    return "Неверный email или пароль. Проверьте данные и попробуйте снова.";
  try {
    const data = (await response.json()) as Record<string, unknown>;
    for (const key of ["detail", "message", "error"]) {
      const value = data[key];
      if (typeof value === "string" && value.trim()) return value;
    }
  } catch {}
  return `Сервис ответил ошибкой ${response.status}`;
};

export const login = async (
  email: string,
  password: string,
): Promise<LoginResponse> => {
  const response = await fetch(`${apiBase}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) throw new Error(await readError(response));

  const data = (await response.json()) as Partial<LoginResponse>;
  if (!data.access_token || !data.user)
    throw new Error("Сервис вернул неполный ответ при входе");

  localStorage.setItem(TOKEN_KEY, data.access_token);
  localStorage.setItem(USER_KEY, JSON.stringify(data.user));
  return { access_token: data.access_token, user: data.user };
};

export const fetchCars = async (signal?: AbortSignal): Promise<Car[]> => {
  const response = await fetch(`${apiBase}/api/cars`, { signal });
  if (!response.ok) throw new Error(await readError(response));

  const data: unknown = await response.json();
  if (Array.isArray(data)) return data as Car[];
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    for (const key of ["items", "cars", "content"]) {
      if (Array.isArray(record[key])) return record[key] as Car[];
    }
  }
  return [];
};
