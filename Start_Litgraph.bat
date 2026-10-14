@echo off
cd /d D:\Litgraph
call .\.venv\Scripts\activate.bat
set PYTHONPATH=%cd%
python launcher.py