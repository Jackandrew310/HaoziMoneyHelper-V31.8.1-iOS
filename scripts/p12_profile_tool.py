#!/usr/bin/env python3
"""Parse decoded Apple .mobileprovision plist and prepare Info.plist + entitlements for P12 codesigning."""

import argparse
import json
import os
import plistlib
import sys


def parse_profile_plist(plist_path: str) -> dict:
    with open(plist_path, "rb") as f:
        data = plistlib.load(f)
    ent = dict(data.get("Entitlements") or {})
    app_id_full = str(ent.get("application-identifier") or "")
    team_ids = data.get("TeamIdentifier") or []
    team_id = str(ent.get("com.apple.developer.team-identifier") or (team_ids[0] if team_ids else ""))
    if not team_id and "." in app_id_full:
        team_id = app_id_full.split(".", 1)[0]

    prefix = f"{team_id}." if team_id else ""
    if prefix and app_id_full.startswith(prefix):
        app_id_suffix = app_id_full[len(prefix):]
    elif "." in app_id_full:
        app_id_suffix = app_id_full.split(".", 1)[1]
    else:
        app_id_suffix = app_id_full

    is_wildcard = (app_id_suffix == "*") or app_id_suffix.endswith(".*")
    raw_groups = ent.get("com.apple.security.application-groups") or []
    app_groups = [str(g).strip() for g in raw_groups if str(g).strip()]
    exp_date = data.get("ExpirationDate")
    exp_str = exp_date.isoformat() if hasattr(exp_date, "isoformat") else str(exp_date or "")

    return {
        "name": str(data.get("Name") or ""),
        "uuid": str(data.get("UUID") or ""),
        "team_id": team_id,
        "team_name": str(data.get("TeamName") or ""),
        "app_id_full": app_id_full,
        "app_id_suffix": app_id_suffix,
        "is_wildcard": is_wildcard,
        "app_groups": app_groups,
        "expiration_date": exp_str,
        "entitlements": ent,
    }


def resolve_bundle_id(profile: dict, requested_id: str, fallback_id: str) -> str:
    suffix = profile["app_id_suffix"]
    req = (requested_id or "").strip()
    fb = (fallback_id or "").strip()

    if not profile["is_wildcard"]:
        return suffix

    if suffix == "*":
        return req or fb

    # Prefix wildcard like "com.company.*"
    base_prefix = suffix[:-1]  # includes trailing dot, e.g. "com.company."
    if req and req.startswith(base_prefix) and len(req) > len(base_prefix):
        return req
    if fb and fb.startswith(base_prefix) and len(fb) > len(base_prefix):
        return fb
    tail = fb.split(".")[-1] if "." in fb else "app"
    return f"{base_prefix}{tail}"


def build_entitlements(profile: dict, target_bundle_id: str, resolved_app_group: str = "") -> dict:
    ent = dict(profile["entitlements"])
    team_id = profile["team_id"]
    if team_id:
        ent["application-identifier"] = f"{team_id}.{target_bundle_id}"
        ent["com.apple.developer.team-identifier"] = team_id

    # Normalize keychain-access-groups wildcards if needed (keep concrete or team wildcard)
    kag = ent.get("keychain-access-groups")
    if isinstance(kag, list) and team_id:
        norm_kag = []
        for item in kag:
            s = str(item)
            if s == f"{team_id}.*":
                norm_kag.append(f"{team_id}.*")
            else:
                norm_kag.append(s)
        ent["keychain-access-groups"] = norm_kag

    # Only keep com.apple.security.application-groups if the profile explicitly grants it
    raw_groups = profile["app_groups"]
    if raw_groups:
        final_groups = []
        for g in raw_groups:
            if g == "group.*" and resolved_app_group:
                final_groups.append(resolved_app_group)
            elif not g.endswith(".*"):
                final_groups.append(g)
        if resolved_app_group and resolved_app_group not in final_groups and any(g.endswith(".*") for g in raw_groups):
            final_groups.insert(0, resolved_app_group)
        if final_groups:
            ent["com.apple.security.application-groups"] = final_groups
        else:
            ent.pop("com.apple.security.application-groups", None)
    else:
        ent.pop("com.apple.security.application-groups", None)

    return ent


def resolve_app_group(profile: dict, main_bundle_id: str) -> str:
    for g in profile["app_groups"]:
        if not g.endswith(".*"):
            return g
    for g in profile["app_groups"]:
        if g == "group.*":
            return f"group.{main_bundle_id}"
        if g.endswith(".*"):
            return f"{g[:-1]}{main_bundle_id.split('.')[-1]}"
    return ""


def patch_info_plist(info_plist_path: str, bundle_id: str, app_group: str = "") -> None:
    with open(info_plist_path, "rb") as f:
        info = plistlib.load(f)
    info["CFBundleIdentifier"] = bundle_id
    if app_group:
        info["HaoziAppGroupIdentifier"] = app_group
    else:
        info.pop("HaoziAppGroupIdentifier", None)
    with open(info_plist_path, "wb") as f:
        plistlib.dump(info, f, fmt=plistlib.FMT_XML)


def main() -> int:
    ap = argparse.ArgumentParser(description="Prepare Info.plist and entitlements from decoded .mobileprovision plist.")
    ap.add_argument("--main-profile-plist", required=True)
    ap.add_argument("--widget-profile-plist", default="")
    ap.add_argument("--main-info-plist", required=True)
    ap.add_argument("--widget-info-plist", default="")
    ap.add_argument("--main-entitlements-out", required=True)
    ap.add_argument("--widget-entitlements-out", default="")
    ap.add_argument("--custom-bundle-id", default="")
    ap.add_argument("--widget-mode", choices=["auto", "keep", "strip"], default="auto")
    ap.add_argument("--summary-json", default="")
    args = ap.parse_args()

    main_prof = parse_profile_plist(args.main_profile_plist)
    with open(args.main_info_plist, "rb") as f:
        orig_main_id = str(plistlib.load(f).get("CFBundleIdentifier") or "com.haozi.moneyhelper.ios")

    main_bundle_id = resolve_bundle_id(main_prof, args.custom_bundle_id, orig_main_id)
    main_app_group = resolve_app_group(main_prof, main_bundle_id)
    main_ent = build_entitlements(main_prof, main_bundle_id, main_app_group)

    with open(args.main_entitlements_out, "wb") as f:
        plistlib.dump(main_ent, f, fmt=plistlib.FMT_XML)
    patch_info_plist(args.main_info_plist, main_bundle_id, main_app_group)

    has_widget_files = bool(args.widget_info_plist and os.path.isfile(args.widget_info_plist))
    has_widget_prof = bool(args.widget_profile_plist and os.path.isfile(args.widget_profile_plist))

    keep_widget = False
    widget_reason = "no_widget_present"
    widget_bundle_id = ""
    widget_app_group = ""

    if has_widget_files:
        if args.widget_mode == "strip":
            keep_widget = False
            widget_reason = "stripped_by_user"
        elif has_widget_prof:
            keep_widget = True
            widget_reason = "dedicated_widget_profile"
        elif main_prof["is_wildcard"]:
            keep_widget = True
            widget_reason = "wildcard_main_profile"
        else:
            if args.widget_mode == "keep":
                print(
                    "ERROR: Main provisioning profile is an explicit single App ID "
                    f"({main_prof['app_id_suffix']}), which cannot sign HaoziWidgetExtension.appex. "
                    "Provide --widget-profile or use --widget-mode auto/strip.",
                    file=sys.stderr,
                )
                return 2
            keep_widget = False
            widget_reason = "auto_stripped_explicit_single_profile"

    if keep_widget:
        w_prof = parse_profile_plist(args.widget_profile_plist) if has_widget_prof else main_prof
        expected_w_id = f"{main_bundle_id}.widgets"
        widget_bundle_id = resolve_bundle_id(w_prof, expected_w_id, expected_w_id)
        if not widget_bundle_id.startswith(f"{main_bundle_id}."):
            print(
                f"ERROR: Widget Bundle ID ({widget_bundle_id}) must be a child prefix of Main Bundle ID ({main_bundle_id}.*).",
                file=sys.stderr,
            )
            return 3
        # Share App Group only if BOTH profiles grant the same group
        w_group = resolve_app_group(w_prof, main_bundle_id)
        shared_group = main_app_group if (main_app_group and (main_app_group == w_group or any(g.endswith(".*") for g in w_prof["app_groups"]))) else ""
        widget_app_group = shared_group
        w_ent = build_entitlements(w_prof, widget_bundle_id, shared_group)
        if args.widget_entitlements_out:
            with open(args.widget_entitlements_out, "wb") as f:
                plistlib.dump(w_ent, f, fmt=plistlib.FMT_XML)
        patch_info_plist(args.widget_info_plist, widget_bundle_id, shared_group)

    summary = {
        "team_id": main_prof["team_id"],
        "team_name": main_prof["team_name"],
        "profile_name": main_prof["name"],
        "profile_wildcard": main_prof["is_wildcard"],
        "expiration_date": main_prof["expiration_date"],
        "main_bundle_id": main_bundle_id,
        "app_group": main_app_group or "(none)",
        "keep_widget": keep_widget,
        "widget_reason": widget_reason,
        "widget_bundle_id": widget_bundle_id,
        "widget_app_group": widget_app_group or "(none)",
    }
    if args.summary_json:
        with open(args.summary_json, "w", encoding="utf-8") as f:
            json.dump(summary, f, ensure_ascii=False, indent=2)
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
