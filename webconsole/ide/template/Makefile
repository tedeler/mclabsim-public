# Project of the web console IDE.
#   Ctrl+Shift+B   build and load into the simulator (experiment selected in the web console)
#   F5             the same, then debug (stops at main)
#   make           only build;  make clean  delete the build results
#
# All .c files of this folder are compiled; the start-up code is added automatically.
SRCS = $(wildcard *.c)
HDRS = $(wildcard *.h)
# -O0: no optimisation – every C line becomes its own machine instructions, in source order, and
# every variable stays visible in the debugger (Disassembly view: C and assembler interleaved).
# -Og or -Os: smaller and faster, but the debugger jumps between lines and hides variables.
OPT  = -O0

# Folder of renode4mc-haw (tools/, common/). In the web console it is /opt/renode4mc;
# with your own clone of the repository:  make R4MC_ROOT=/path/to/renode4mc-haw
R4MC_ROOT ?= /opt/renode4mc
include $(R4MC_ROOT)/tools/tm4c.mk
