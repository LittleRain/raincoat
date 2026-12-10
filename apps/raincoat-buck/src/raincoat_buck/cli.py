"""Single package entry point; management commands do not load native adapters."""
import argparse
import json
import sys
import subprocess
from . import __version__


def main():
    argv=sys.argv[1:]
    if argv==['--version'] or argv==['version']:
        print(__version__);return
    commands={'setup','doctor','update','init','sync','gc'}
    if not argv or argv[0] in ('-h','--help'):
        print('buck '+__version__+'\nCommands: mcp, status, submit, resume, tasks, get, wait, cancel, init, sync, setup, doctor, gc, update\nUse buck COMMAND --help for options.');return
    if argv[0] not in commands:
        if sys.platform not in ('darwin','win32'):
            print(json.dumps({'error':'当前运行时后端只支持 macOS 和 Windows。'},ensure_ascii=True),file=sys.stderr);raise SystemExit(1)
        from .bridge import main as bridge_main
        bridge_main();return
    from . import management

    parser=argparse.ArgumentParser(prog='buck');sub=parser.add_subparsers(dest='command',required=True)
    p = sub.add_parser('setup')
    p.add_argument('--apply', action='store_true')
    p.add_argument('--check', action='store_true', help='inspect registration without changing files')
    p.add_argument('--config-file', '--output', dest='config_file')
    ignore = p.add_mutually_exclusive_group()
    ignore.add_argument('--ignore-client')
    ignore.add_argument('--unignore-client')
    p = sub.add_parser('doctor')
    p.add_argument('--backend', choices=('all', *management.BACKENDS, 'codex'), default='all')
    p.add_argument('--install-deps', action='store_true')
    p.add_argument('--verify', action='store_true', help='run a small task on each selected default model')
    p.add_argument('--clients', action='store_true', help='check MCP registration and handshake without calling models')
    p.add_argument('--matrix', action='store_true', help='plan interoperability checks')
    p.add_argument('--confirm', action='store_true', help='run matrix model checks and use account quota')
    p = sub.add_parser('gc')
    p.add_argument('--older-than', default='30d', help='retention period, for example 30d or 24h')
    p.add_argument('--apply', action='store_true', help='delete matching terminal task directories')
    p = sub.add_parser('init')
    p.add_argument('--yes', action='store_true', help='apply changes')
    p.add_argument('--verify', action='store_true')
    p = sub.add_parser('sync')
    p.add_argument('--apply', action='store_true')
    p.add_argument('--verify', action='store_true')
    p.add_argument('--all-verify', action='store_true', help='verify all ready backends, including cached checks')
    for name in ('setup', 'doctor', 'sync'):
        sub.choices[name].add_argument('--client', choices=management.CLIENT_CHOICES, default='auto')
    for name in ('setup', 'doctor', 'sync', 'init'):
        sub.choices[name].add_argument('--dsh-profile', default='desktop')
    p=sub.add_parser('update');p.add_argument('--check',action='store_true');p.add_argument('--version',dest='target_version');p.add_argument('--from',dest='source')
    args=vars(parser.parse_args(argv));command=args.pop('command')
    try:
        if command=='update':
            from .updates import update
            result=update(**args)
        else:
            if command == 'sync':
                all_verify = args.pop('all_verify')
                args['verify'] = args['verify'] or all_verify
                args['only_changed_verify'] = not all_verify
            result=getattr(management,command)(**args)
        print(json.dumps(result,ensure_ascii=True,indent=2))
        if command in {'doctor', 'init', 'sync'} and not result['healthy']:
            raise SystemExit(1)
        if command == 'gc' and result.get('errors'):
            raise SystemExit(1)
    except (OSError,ValueError,RuntimeError,ImportError,subprocess.SubprocessError) as error:
        print(json.dumps({'error':str(error)},ensure_ascii=True),file=sys.stderr);raise SystemExit(1)
