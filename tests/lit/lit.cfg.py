import os
from pathlib import Path
import lit.formats

config.name = 'CycleScope LLVM pass'
config.test_format = lit.formats.ShTest(False)
config.suffixes = ['.ll']
config.test_source_root = str(Path(__file__).parent)
config.test_exec_root = os.getenv('LIT_TMP_PATH', config.test_source_root)
root = Path(__file__).resolve().parents[2]
config.substitutions.append(('%lower', str(root / 'out' / 'cyclescope-lower')))
config.substitutions.append(('%filecheck', os.getenv('FILECHECK', 'FileCheck')))
