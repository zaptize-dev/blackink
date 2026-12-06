#!/usr/bin/env python3
"""
Patch exllamav3/modules/hyperconnections.py to support EXL3-quantized
input_mix_weight_down / input_mix_weight_up tensors (e.g. Mia-AiLab/Qwen4-35B-A3B-EXL3-16GB).
Idempotent: safe to run multiple times.
"""
import importlib.util
import pathlib
import sys

spec = importlib.util.find_spec("exllamav3.modules.hyperconnections")
if not spec or not spec.origin:
    print("ERROR: exllamav3.modules.hyperconnections not found in current Python environment", file=sys.stderr)
    sys.exit(1)

path = pathlib.Path(spec.origin)
src = path.read_text(encoding="utf-8")

MARKER = "# BLACKINK_EXL3_HYPERCONN_PATCH"
if MARKER in src:
    print(f"Already patched: {path}")
    sys.exit(0)

OLD_BLOCK = '''        down = stc.get_tensor(f"{self.key}.input_mix_weight_down.weight", device, no_defer = True, arena = False)
        up = stc.get_tensor(f"{self.key}.input_mix_weight_up.weight", device, no_defer = True, arena = False)'''

NEW_BLOCK = '''        # BLACKINK_EXL3_HYPERCONN_PATCH
        def _load_hc_proj(subkey: str):
            base = f"{self.key}.{subkey}"
            if stc.has_tensor(f"{base}.weight"):
                return stc.get_tensor(f"{base}.weight", device, no_defer = True, arena = False)
            from .quant.exl3 import LinearEXL3
            trellis = stc.get_tensor(f"{base}.trellis", device, no_defer = True, arena = False)
            su = stc.get_tensor(f"{base}.su", device, optional = True, no_defer = True, arena = False)
            sv = stc.get_tensor(f"{base}.sv", device, optional = True, no_defer = True, arena = False)
            suh = stc.get_tensor(f"{base}.suh", device, optional = True, no_defer = True, arena = False)
            svh = stc.get_tensor(f"{base}.svh", device, optional = True, no_defer = True, arena = False)
            mcg = stc.get_tensor(f"{base}.mcg", device, optional = True, no_defer = True, arena = False)
            mul1 = stc.get_tensor(f"{base}.mul1", device, optional = True, no_defer = True, arena = False)
            in_f = suh.shape[0] if suh is not None else su.shape[0] * 16
            out_f = svh.shape[0] if svh is not None else sv.shape[0] * 16
            lin = LinearEXL3(self.config, in_f, out_f, su = su, sv = sv, suh = suh, svh = svh, trellis = trellis, mcg = mcg, mul1 = mul1, key = base)
            w = lin.get_weight_tensor().T.contiguous()
            del lin, trellis, su, sv, suh, svh, mcg, mul1
            return w
        down = _load_hc_proj("input_mix_weight_down")
        up = _load_hc_proj("input_mix_weight_up")'''

if OLD_BLOCK not in src:
    print(f"ERROR: Expected target block not found in {path}", file=sys.stderr)
    sys.exit(1)

path.write_text(src.replace(OLD_BLOCK, NEW_BLOCK, 1), encoding="utf-8")
print(f"Patched successfully: {path}")
