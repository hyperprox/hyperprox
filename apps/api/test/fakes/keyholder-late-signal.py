# Runs bin/hyperprox-keyholder and gives it a stop signal at the worst moment: after Python's last look for signals and
# before the wait for the next request begins. raise() and epoll_wait() are called one after the other from C (map, inside
# list), so no Python code runs in between and the signal's handler has to wait until something ends that wait.
#   python3 keyholder-late-signal.py <hyperprox-keyholder> <TERM|INT> <file: once it exists, the next wait gets the signal> [keyholder options]
import ctypes
import functools
import importlib.machinery
import importlib.util
import operator
import os
import signal
import sys

program, name, armed = sys.argv[1:4]
sys.argv = [program, *sys.argv[4:]]
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader('keyholder', program)
spec = importlib.util.spec_from_loader('keyholder', loader)
keyholder = importlib.util.module_from_spec(spec)
loader.exec_module(keyholder)
late = functools.partial(ctypes.CDLL(None)['raise'], getattr(signal, f'SIG{name}'))


class LateSignal:
    def __init__(self, epoll):
        self.epoll = epoll

    def __getattr__(self, attr):
        return getattr(self.epoll, attr)

    def poll(self, *args):
        if not os.path.exists(armed):
            return self.epoll.poll(*args)
        os.unlink(armed)
        return list(map(operator.call, [late, functools.partial(self.epoll.poll, *args)]))[1]


class Selector(keyholder.selectors.EpollSelector):
    def __init__(self):
        super().__init__()
        self._selector = LateSignal(self._selector)


keyholder.selectors.DefaultSelector = Selector
keyholder.main()
