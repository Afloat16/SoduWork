"""Read and apply the model controls actually advertised by an ACP session."""
import re


def _choices(option):
    result = {}
    for entry in option.get("options") or []:
        if not isinstance(entry, dict):
            continue
        if isinstance(entry.get("options"), list):
            result.update(_choices(entry))
        elif isinstance(entry.get("value"), str):
            result[entry["value"]] = str(entry.get("name") or entry["value"])
    return result


def _option(session, category):
    for item in session.get("configOptions") or []:
        if isinstance(item, dict) and item.get("type") == "select" and item.get("category") == category:
            return item
    return {}


def _model_options(session):
    control = _option(session, "model")
    if control:
        return control.get("currentValue"), _choices(control)
    legacy = session.get("models") or {}
    if not isinstance(legacy, dict):
        return None, {}
    return legacy.get("currentModelId"), {
        entry["modelId"]: str(entry.get("name") or entry["modelId"])
        for entry in legacy.get("availableModels") or []
        if isinstance(entry, dict) and isinstance(entry.get("modelId"), str)}


def _set(bridge, session, category, value):
    control = _option(session, category)
    if value not in _choices(control):
        raise ValueError("该 CLI 会话未提供所选模型或思考强度，请刷新模型列表后重试。")
    if control.get("currentValue") == value:
        return session
    updated = bridge.request("session/set_config_option", {
        "sessionId": bridge.session_id, "configId": control["id"], "value": value})
    if _option(updated, category).get("currentValue") != value:
        raise ValueError("CLI 没有确认应用所选模型或思考强度。")
    return {**session, **updated}


def apply(bridge, session, model, effort):
    if model:
        if _option(session, "model"):
            session = _set(bridge, session, "model", model)
        else:
            current, available = _model_options(session)
            if model not in available:
                raise ValueError("该 CLI 会话未提供所选模型，请重新选择。")
            if model != current:
                bridge.request("session/set_model", {"sessionId": bridge.session_id, "modelId": model})
                # A legacy model switch doesn't refresh model-specific effort options.
                session = {**session, "models": {**session["models"], "currentModelId": model},
                           "configOptions": []}
    if effort:
        session = _set(bridge, session, "thought_level", effort)
    return session


def reasoning(session):
    option = _option(session, "thought_level")
    levels = [value for value in _choices(option) if re.fullmatch(r"[a-z][a-z0-9_-]{0,23}", value)]
    return {"reasoningLevels": levels, "defaultReasoning": option.get("currentValue") if option.get("currentValue") in levels else ""}


def catalog(session):
    current, available = _model_options(session)
    current_effort = reasoning(session)
    models = [{"id": key, "label": label[:160],
               **(current_effort if key == current else {"reasoningLevels": [], "defaultReasoning": ""})}
              for key, label in available.items() if re.fullmatch(r"[A-Za-z0-9][\w.@:/+-]{0,159}", key, re.ASCII)]
    return {"vendorModels": True, "catalogAvailable": bool(models), "nativeDefaultAvailable": True, "models": models}
