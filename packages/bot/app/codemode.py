import ast
import logging
from typing import Callable, cast

from .models import Json

log = logging.getLogger(__name__)

# Ограничения на один запуск. Они защищают сервис от слишком длинного кода,
# большого числа вызовов инструментов и бесконечных циклов.
MAX_CALLS = 6
MAX_CHARS = 2000
MAX_STEPS = 5000

# Белый список узлов AST. Модель может писать только то, что перечислено здесь.
# Проверка идёт до исполнения, поэтому опасный код не успевает ничего сделать.
_ALLOWED = (
    # Программа и отдельное выражение.
    ast.Module,
    ast.Expr,
    # Присваивание и +=.
    ast.Assign,
    ast.AugAssign,
    # Управляющие конструкции.
    ast.For,
    ast.If,
    ast.Pass,
    ast.Break,
    ast.Continue,
    # Имена переменных и режимы загрузки/сохранения.
    ast.Name,
    ast.Load,
    ast.Store,
    # Вызовы инструментов и именованные аргументы.
    ast.Call,
    ast.keyword,
    # Литералы: числа, строки, списки, кортежи, словари.
    ast.Constant,
    ast.List,
    ast.Tuple,
    ast.Dict,
    # Доступ по индексу и ключу: x[0], x["key"].
    ast.Subscript,
    # Атрибут нужен только для dict.get; другие атрибуты запрещены в _method.
    ast.Attribute,
    # Унарные операторы: -x и not x.
    ast.UnaryOp,
    ast.USub,
    ast.Not,
    # Бинарные операторы.
    ast.BinOp,
    ast.Add,
    ast.Sub,
    ast.Mult,
    ast.Div,
    ast.FloorDiv,
    ast.Mod,
    # Сравнения.
    ast.Compare,
    ast.Eq,
    ast.NotEq,
    ast.Lt,
    ast.LtE,
    ast.Gt,
    ast.GtE,
    ast.In,
    ast.NotIn,
    # Логические and/or.
    ast.BoolOp,
    ast.And,
    ast.Or,
    # Тернарное выражение и f-строки.
    ast.IfExp,
    ast.JoinedStr,
    ast.FormattedValue,
    # List comprehension.
    ast.ListComp,
    ast.comprehension,
)

# Разрешённые встроенные функции. Здесь нет open, eval, exec и __import__,
# поэтому код модели не может выйти в файловую систему или сеть.
_SAFE: dict[str, Callable[..., object]] = {
    "len": len,
    "min": min,
    "max": max,
    "round": round,
    "str": str,
    "int": int,
    "float": float,
    "range": range,
}


class CodeModeError(Exception):
    """Модель написала код вне разрешённого подмножества"""


class _Break(Exception):
    """Внутренний сигнал для break: он не должен выйти за пределы _exec"""


class _Continue(Exception):
    """Внутренний сигнал для continue: он не должен выйти за пределы _exec"""


class _State:
    """Состояние одного запуска скрипта"""

    def __init__(
        self, namespace: dict[str, Callable[..., Json]], env: dict[str, Json]
    ) -> None:
        # Инструменты, разрешённые текущей роли.
        self.namespace = namespace
        # Переменные, которые создала программа.
        self.env = env
        # Строки, напечатанные через print().
        self.output: list[str] = []
        # Счётчик шагов. Нужен, чтобы остановить бесконечный цикл.
        self.steps = 0

    def tick(self) -> None:
        """Считает шаг и падает, если лимит исчерпан"""
        self.steps += 1
        if self.steps > MAX_STEPS:
            raise CodeModeError("превышен лимит шагов")


def run(code: str, namespace: dict[str, Callable[..., Json]]) -> dict[str, Json]:
    """Выполняет скрипт модели и возвращает результат

    В результате лежат переменные, строки из print() и последнее выражение
    """
    # 1. Длинный код отклоняем сразу, ещё до разбора.
    if len(code) > MAX_CHARS:
        raise CodeModeError("код слишком длинный")

    # 2. Разбираем строку в дерево AST. Режим exec нужен, потому что на входе
    #    не одно выражение, а набор операторов.
    try:
        tree = ast.parse(code, mode="exec")
    except (SyntaxError, ValueError) as exc:
        raise CodeModeError(f"синтаксическая ошибка: {exc}") from exc

    # 3. Проверяем каждый узел дерева по белому списку. Это делается до
    #    исполнения, чтобы опасный код не успел выполнить ни одной строки.
    for node in ast.walk(tree):
        if not isinstance(node, _ALLOWED):
            raise CodeModeError(f"узел {type(node).__name__} запрещён")

    # 4. Считаем вызовы заранее. Иначе скрипт успел бы вызвать часть
    #    инструментов и только потом упереться в лимит.
    calls = sum(
        isinstance(node, ast.Call)
        for statement in tree.body
        for node in ast.walk(statement)
    )
    if calls > MAX_CALLS:
        raise CodeModeError("слишком много вызовов инструментов")

    # 5. Исполняем операторы по одному и собираем результат.
    state = _State(namespace, {})
    results: dict[str, Json] = {}
    last: Json = None
    try:
        for statement in tree.body:
            # Любой оператор и любая итерация цикла считаются шагом.
            state.tick()
            value = _exec(statement, state)
            if isinstance(statement, ast.Expr):
                # Последнее выражение считаем «возвращаемым значением».
                last = value
            elif isinstance(statement, ast.Assign):
                name = cast(ast.Name, statement.targets[0]).id
                results[name] = state.env[name]
            elif isinstance(statement, ast.AugAssign):
                name = cast(ast.Name, statement.target).id
                results[name] = state.env[name]
    except CodeModeError:
        # Наши собственные ошибки уже понятны, пробрасываем как есть.
        raise
    except Exception as exc:
        # Чужие исключения не должны раскрывать внутренности сервиса.
        raise CodeModeError(f"некорректная программа: {type(exc).__name__}") from exc

    # 6. Добавляем в результат всё, что программа напечатала.
    if state.output:
        results["_output"] = "\n".join(state.output)

    # 7. Добавляем переменные, которые не попали в результат выше.
    results.update(
        {name: value for name, value in state.env.items() if name not in results}
    )

    # 8. Если скрипт заканчивается выражением, отдаём его отдельным ключом.
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        results["_last"] = last
    return results


def _exec(statement: ast.stmt, state: _State) -> Json:
    """Исполняет один оператор и возвращает значение, если это выражение"""
    if isinstance(statement, ast.Expr):
        # Просто вычисляем выражение, например `search_docs("q")`.
        return _eval(statement.value, state)

    if isinstance(statement, ast.Assign):
        targets = statement.targets
        # Разрешаем только `x = ...`. Присваивание в атрибут или индекс
        # меняло бы объекты снаружи, поэтому такие варианты запрещены.
        if len(targets) != 1 or not isinstance(targets[0], ast.Name):
            raise CodeModeError("разрешено только присваивание одной переменной")
        state.env[targets[0].id] = _eval(statement.value, state)
        return None

    if isinstance(statement, ast.AugAssign):
        # Это `x += ...`. Переменная должна уже существовать.
        if not isinstance(statement.target, ast.Name):
            raise CodeModeError("разрешено только присваивание одной переменной")
        name = statement.target.id
        if name not in state.env:
            raise CodeModeError(f"неизвестная переменная: {name}")
        state.env[name] = _bin(
            statement.op, state.env[name], _eval(statement.value, state)
        )
        return None

    if isinstance(statement, ast.If):
        # Выбираем одну ветку и исполняем её операторы по очереди.
        branch = statement.body if _eval(statement.test, state) else statement.orelse
        for child in branch:
            state.tick()
            _exec(child, state)
        return None

    if isinstance(statement, ast.For):
        # Перебираем элементы. break/continue ловим своими исключениями,
        # потому что обычный break не умеет выходить из вложенного вызова.
        for item in _iterate(_eval(statement.iter, state)):
            state.tick()
            _bind(statement.target, item, state)
            try:
                for child in statement.body:
                    state.tick()
                    _exec(child, state)
            except _Break:
                break
            except _Continue:
                continue
        else:
            # Ветка else у for выполняется, если не было break.
            for child in statement.orelse:
                state.tick()
                _exec(child, state)
        return None

    if isinstance(statement, ast.Pass):
        # pass ничего не делает.
        return None

    if isinstance(statement, ast.Break):
        # Сигнал поймает цикл выше.
        raise _Break()

    if isinstance(statement, ast.Continue):
        # Сигнал поймает цикл выше.
        raise _Continue()

    raise CodeModeError("неподдерживаемый оператор")


def _bind(target: ast.expr, value: Json, state: _State) -> None:
    """Привязывает элемент цикла к переменной или распаковывает кортеж"""
    if isinstance(target, ast.Name):
        state.env[target.id] = value
        return

    if isinstance(target, ast.Tuple) and isinstance(value, list):
        # Поддерживаем `for a, b in ...`, если элементов ровно столько же.
        if len(target.elts) != len(value):
            raise CodeModeError("не совпадает размер распаковки")
        for node, item in zip(target.elts, value):
            _bind(node, item, state)
        return

    raise CodeModeError("неподдерживаемая цель цикла")


def _iterate(value: Json) -> list[Json]:
    """Возвращает элементы, которые можно перебрать в for"""
    if isinstance(value, dict):
        # У словаря перебираем ключи, как в обычном Python.
        return [str(key) for key in value]

    if isinstance(value, (list, str)):
        return list(cast(list[Json], value))

    if isinstance(value, range):
        # range ленивый, но нам нужен список. Проверяем длину заранее,
        # чтобы range(2_000_000_000) не съел память.
        if len(value) > MAX_STEPS:
            raise CodeModeError("range слишком большой")
        return list(value)

    raise CodeModeError("значение не итерируется")


def _eval(node: ast.expr, state: _State) -> Json:
    """Вычисляет выражение и возвращает простое JSON-значение"""
    if isinstance(node, ast.Constant):
        # Разрешаем только строки, числа, bool и None. Байты, complex и
        # остальные типы модели не нужны.
        value = node.value
        if isinstance(value, (str, int, float, bool)) or value is None:
            return value
        raise CodeModeError("неподдерживаемый литерал")

    if isinstance(node, ast.Name):
        # Переменная должна быть создана раньше.
        if node.id not in state.env:
            raise CodeModeError(f"неизвестная переменная: {node.id}")
        return state.env[node.id]

    if isinstance(node, ast.List):
        # Список вычисляем поэлементно.
        return [_eval(item, state) for item in node.elts]

    if isinstance(node, ast.Tuple):
        # Кортеж превращаем в список: JSON не знает кортежей.
        return [_eval(item, state) for item in node.elts]

    if isinstance(node, ast.Dict):
        # Распаковку `**` запрещаем, ключи должны быть простыми.
        if any(key is None for key in node.keys):
            raise CodeModeError("распаковка словаря запрещена")
        out: dict[str, Json] = {}
        for key, value in zip(node.keys, node.values):
            name = _eval(cast(ast.expr, key), state)
            if isinstance(name, (list, dict)):
                raise CodeModeError("ключи словаря должны быть скалярными литералами")
            out[str(name)] = _eval(value, state)
        return out

    if isinstance(node, ast.Subscript):
        # Индексация вида x[0] или x["key"].
        target = _eval(node.value, state)
        key = _eval(node.slice, state)
        if not isinstance(target, (list, dict, str)) or isinstance(key, (list, dict)):
            raise CodeModeError("неподдерживаемая индексация")
        try:
            return cast(Json, target[key])  # type: ignore[index]
        except (KeyError, IndexError, TypeError) as exc:
            raise CodeModeError("индексация не удалась") from exc

    if isinstance(node, ast.UnaryOp):
        return _unary(node.op, _eval(node.operand, state))

    if isinstance(node, ast.BinOp):
        return _bin(node.op, _eval(node.left, state), _eval(node.right, state))

    if isinstance(node, ast.BoolOp):
        # Повторяем поведение Python: and/or возвращают не bool, а один из
        # операндов. Это важно для `x or default`.
        values = [_eval(item, state) for item in node.values]
        if isinstance(node.op, ast.And):
            return next((item for item in values if not item), values[-1])
        return next((item for item in values if item), values[-1])

    if isinstance(node, ast.Compare):
        # Поддерживаем цепочки вида 1 < x <= 10.
        left = _eval(node.left, state)
        for op, comparator in zip(node.ops, node.comparators):
            right = _eval(comparator, state)
            if not _compare(op, left, right):
                return False
            left = right
        return True

    if isinstance(node, ast.IfExp):
        # Тернарное выражение `a if condition else b`.
        return _eval(node.body if _eval(node.test, state) else node.orelse, state)

    if isinstance(node, ast.JoinedStr):
        # f-строка: склеиваем обычные куски и значения в фигурных скобках.
        return "".join(
            _format(value, state)
            if isinstance(value, ast.FormattedValue)
            else str(_eval(value, state))
            for value in node.values
        )

    if isinstance(node, ast.ListComp):
        return _comprehension(node, state)

    if isinstance(node, ast.Call):
        return _call(node, state)

    raise CodeModeError("неподдерживаемое выражение")


def _comprehension(node: ast.ListComp, state: _State) -> list[Json]:
    """Выполняет list comprehension с одним генератором"""
    # Вложенные генераторы не поддерживаем, чтобы не усложнять песочницу.
    if len(node.generators) != 1:
        raise CodeModeError("вложенные comprehension запрещены")

    generator = node.generators[0]
    out: list[Json] = []
    for item in _iterate(_eval(generator.iter, state)):
        state.tick()
        _bind(generator.target, item, state)
        # Условия if в comprehension проверяем перед добавлением элемента.
        if all(_eval(condition, state) for condition in generator.ifs):
            out.append(_eval(node.elt, state))
    return out


def _format(node: ast.FormattedValue, state: _State) -> str:
    """Форматирует одно значение внутри f-строки"""
    value = _eval(node.value, state)
    # Спецификация формата тоже может быть выражением, но на практике это
    # строка вроде `>10` или `.2f`.
    spec = (
        _eval(node.format_spec, state)
        if isinstance(node.format_spec, ast.JoinedStr)
        else ""
    )
    return format(value, cast(str, spec)) if spec else str(value)


def _unary(op: ast.unaryop, value: Json) -> Json:
    """Выполняет унарный минус или not"""
    if isinstance(op, ast.USub) and isinstance(value, (int, float)):
        return -value
    if isinstance(op, ast.Not):
        return not value
    raise CodeModeError("неподдерживаемый унарный оператор")


def _bin(op: ast.operator, left: Json, right: Json) -> Json:
    """Выполняет арифметику или конкатенацию"""
    # Для строк и списков разрешено только сложение.
    if (
        isinstance(op, ast.Add)
        and isinstance(left, (str, list))
        and isinstance(right, type(left))
    ):
        return cast(Json, left + right)  # type: ignore[operator]

    # Остальные операторы работают только с числами.
    if not isinstance(left, (int, float)) or not isinstance(right, (int, float)):
        raise CodeModeError("неподдерживаемые операнды")

    if isinstance(op, ast.Add):
        return left + right
    if isinstance(op, ast.Sub):
        return left - right
    if isinstance(op, ast.Mult):
        return left * right
    if isinstance(op, ast.Div):
        return left / right
    if isinstance(op, ast.FloorDiv):
        return left // right
    if isinstance(op, ast.Mod):
        return left % right
    raise CodeModeError("неподдерживаемый оператор")


def _compare(op: ast.cmpop, left: Json, right: Json) -> bool:
    """Сравнивает два значения"""
    if isinstance(op, ast.Eq):
        return left == right
    if isinstance(op, ast.NotEq):
        return left != right
    if isinstance(op, ast.Lt):
        return bool(left < right)  # type: ignore[operator]
    if isinstance(op, ast.LtE):
        return bool(left <= right)  # type: ignore[operator]
    if isinstance(op, ast.Gt):
        return bool(left > right)  # type: ignore[operator]
    if isinstance(op, ast.GtE):
        return bool(left >= right)  # type: ignore[operator]
    if isinstance(op, ast.In):
        return left in right  # type: ignore[operator]
    if isinstance(op, ast.NotIn):
        return left not in right  # type: ignore[operator]
    raise CodeModeError("неподдерживаемое сравнение")


def _call(node: ast.Call, state: _State) -> Json:
    """Вызывает print, инструмент или безопасную функцию"""
    # Вызов вида obj.method() разрешён только для dict.get.
    if isinstance(node.func, ast.Attribute):
        return _method(node.func, node, state)

    # Остальные вызовы должны быть прямыми: имя(...).
    if not isinstance(node.func, ast.Name):
        raise CodeModeError("разрешены только прямые вызовы")

    name = node.func.id

    # Сначала вычисляем все аргументы.
    args = [_eval(arg, state) for arg in node.args]
    kwargs: dict[str, Json] = {}
    for keyword in node.keywords:
        if keyword.arg is None:
            raise CodeModeError("**kwargs запрещён")
        kwargs[keyword.arg] = _eval(keyword.value, state)

    # print просто складывает строки, чтобы потом вернуть их в _output.
    if name == "print":
        state.output.append(" ".join(str(arg) for arg in args))
        return None

    # Инструмент из белого списка роли.
    if name in state.namespace:
        try:
            return state.namespace[name](*args, **kwargs)
        except Exception:
            # Ошибка инструмента не должна ломать весь ход: отдаём её модели.
            log.exception("инструмент %s упал", name)
            return {"error": f"{name} завершилась с ошибкой"}

    # Простые встроенные функции без kwargs.
    if name in _SAFE and not kwargs:
        try:
            return cast(Json, _SAFE[name](*args))
        except (TypeError, ValueError) as exc:
            raise CodeModeError(f"{name} завершилась с ошибкой") from exc

    raise CodeModeError(f"неизвестная функция: {name}")


def _method(method: ast.Attribute, call: ast.Call, state: _State) -> Json:
    """Разрешает только dict.get(...) и ничего больше"""
    # Любой другой метод вроде obj.__class__ или str.format запрещён.
    if method.attr != "get":
        raise CodeModeError(f"метод {method.attr} запрещён")

    target = _eval(method.value, state)
    if not isinstance(target, dict):
        raise CodeModeError("get() требует словарь")

    args = [_eval(arg, state) for arg in call.args]
    if not args or isinstance(args[0], (list, dict)):
        raise CodeModeError("некорректный ключ get()")

    default = args[1] if len(args) > 1 else None
    return cast(Json, target.get(str(args[0]), default))
