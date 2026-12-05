"""wptrunner product "electron".

Drives an Electron binary through Electron's own ChromeDriver, with a small
shell app (--electron-app=<dir>, passed to Electron as --app=<dir>).
Everything is reused from wptrunner's built-in `chrome` product except:

  * --app=<shell dir> is added and --headless is never passed (Electron has
  no headless mode); --electron-xvfb gives every browser instance its own
  X server instead. The feature override --headless implies in Chromium
  (PaintHolding off) is passed explicitly.
  * Experimental web platform features are off unless asked for, either with
  --enable-experimental or by passing the switches through --binary-arg.
  The chrome product turns them on when nothing is said.
  * run_info gets the Electron and Chromium versions, so reports say what
  was tested.

wpt.py registers it in the `wptrunner.products` entry point group (see
register_product there), so `wpt run electron ...` works without changes to
wpt.
"""

import collections
import json
import os
import shlex
import subprocess
import threading

from wptrunner.browsers import chrome as chrome_product
from wptrunner.browsers.base import get_timeout_multiplier, require_arg
from wptrunner.browsers.chrome import ChromeBrowser
from wptrunner.executors.base import PytestExecutor
from wptrunner.executors.executorchrome import (
    ChromeDriverCrashTestExecutor,
    ChromeDriverPrintRefTestExecutor,
    ChromeDriverRefTestExecutor,
    ChromeDriverTestharnessExecutor,
)
from wptrunner.products import Product

EXPERIMENTAL_FLAGS = ("--enable-experimental-web-platform-features",
                      "--enable-blink-test-features")

# What --headless changes in Chromium besides the window, for the Chrome runs
# the results are compared with: it turns the PaintHolding feature off
# (content/public/common/content_switch_dependent_feature_overrides.cc). With
# the feature on, the compositor commit of the first frame of an http(s) page
# is deferred, which tests that count paints can observe.
HEADLESS_EQUIVALENT_ARGS = ("--disable-features=PaintHolding",)


def add_arguments(parser):
  group = parser.add_argument_group("Electron-specific")
  group.add_argument(
      "--electron-app",
      dest="electron_app",
      default=None,
      help="Path to the Electron WPT shell app directory (passed as --app)"
  )
  group.add_argument(
      "--electron-explicit-webdriver-port",
      dest="electron_explicit_webdriver_port",
      action="store_true",
      default=False,
      help="Do not pass --ignore-explicit-port to chromedriver. Needed on hosts "
      "without IPv6, where chromedriver then reports port 0.")
  group.add_argument(
      "--electron-xvfb",
      dest="electron_xvfb",
      action="store_true",
      default=False,
      help=
      "Start a private Xvfb for every browser instance. Windows sharing one X "
      "display take focus, fullscreen and the clipboard from each other.")
  group.add_argument(
      "--electron-window-manager",
      dest="electron_window_manager",
      default=None,
      help=
      "Window manager command to start on every private Xvfb, e.g. fluxbox. "
      "Without one nothing minimizes windows or hands focus on when a window "
      "closes.")
  group.add_argument(
      "--electron-window-manager-log",
      dest="electron_window_manager_log",
      default=None,
      help=
      "File to append the output of the window managers to. Every window "
      "manager that exits by itself is also noted in <file>.failed, for "
      "whatever starts wptrunner to check: wptrunner itself only starts the "
      "browser again.")
  group.add_argument(
      "--electron-strip-feature-params",
      dest="electron_strip_feature_params",
      action="store_true",
      default=False,
      help=
      "Drop ':param/value' from --enable-features entries. Builds with DCHECKs "
      "abort on them (https://github.com/electron/electron/issues/55990).")


def check_args(**kwargs):
  require_arg(kwargs, "webdriver_binary")
  require_arg(kwargs, "binary")
  require_arg(kwargs, "electron_app")
  if not os.path.isfile(os.path.join(kwargs["electron_app"], "package.json")):
    raise ValueError("--electron-app must be a directory with a package.json")


def browser_kwargs(logger, test_type, run_info_data, config, subsuite,
                   **kwargs):  # pylint: disable=unused-argument
  rv = chrome_product.browser_kwargs(logger, test_type, run_info_data, config,
                                     **kwargs)
  rv["explicit_port"] = kwargs.get("electron_explicit_webdriver_port", False)
  rv["xvfb"] = kwargs.get("electron_xvfb", False)
  rv["window_manager"] = kwargs.get("electron_window_manager")
  rv["window_manager_log"] = kwargs.get("electron_window_manager_log")
  return rv


def executor_kwargs(logger, test_type, test_environment, run_info_data,
                    subsuite, **kwargs):
  kwargs = dict(kwargs)
  explicit_experimental = kwargs.get("enable_experimental")
  if explicit_experimental is None:
    kwargs["enable_experimental"] = False
  kwargs["headless"] = False
  rv = chrome_product.executor_kwargs(logger, test_type, test_environment,
                                      run_info_data, subsuite, **kwargs)
  requested = kwargs.get("binary_args") or []
  opts = rv["capabilities"]["goog:chromeOptions"]
  args = [
      a for a in opts["args"]
      if not a.startswith("--headless") and not a.startswith("--app=")
  ]
  if not explicit_experimental:
    args = [a for a in args if a not in EXPERIMENTAL_FLAGS or a in requested]
  if kwargs.get("electron_strip_feature_params"):
    args = [_strip_feature_params(a) for a in args]
  args.extend(HEADLESS_EQUIVALENT_ARGS)
  args.insert(0, f"--app={os.path.abspath(kwargs['electron_app'])}")
  opts["args"] = args
  if "binary_args" in rv:
    rv["binary_args"] = args
  return rv


def _strip_feature_params(arg):
  if not arg.startswith("--enable-features="):
    return arg
  features = arg.split("=", 1)[1].split(",")
  return f"--enable-features={','.join((f.split(':', 1)[0] for f in features))}"


def env_extras(**kwargs):  # pylint: disable=unused-argument
  return []


def run_info_extras(logger, **kwargs):
  binary = kwargs.get("binary")
  if not binary:
    return {}
  env = dict(os.environ, ELECTRON_RUN_AS_NODE="1")
  env.pop("NODE_OPTIONS", None)
  try:
    out = subprocess.check_output([
        binary, "-p",
        "JSON.stringify({e: process.versions.electron, c: process.versions.chrome})"
    ],
                                  env=env,
                                  timeout=60)
    versions = json.loads(out)
    return {"electron_version": versions["e"], "browser_version": versions["c"]}
  except Exception as e:  # pylint: disable=broad-except
    logger.warning(f"Could not get the Electron version: {e}")
    return {}


def _copy_output(stream, tail, log_path, prefix):
  log = None
  if log_path:
    # Several browser instances append to the same file, a line at a time.
    # pylint: disable-next=consider-using-with
    log = open(log_path, "a", encoding="utf-8", errors="replace")
  try:
    for line in stream:
      tail.append(line.rstrip())
      if log:
        log.write(prefix + line)
        log.flush()
  finally:
    stream.close()
    if log:
      log.close()


class ElectronBrowser(ChromeBrowser):

  def __init__(self,
               logger,
               explicit_port=False,
               xvfb=False,
               window_manager=None,
               window_manager_log=None,
               **kwargs):
    super().__init__(logger, **kwargs)
    self._explicit_port = explicit_port
    self._use_xvfb = xvfb
    self._xvfb = None
    self._window_manager = window_manager
    self._wm_log = window_manager_log
    self._wm = None
    self._wm_output = None
    self._wm_reader = None

  def start(self, group_metadata, **kwargs):
    if self._use_xvfb and (self._xvfb is None or self._xvfb.poll() is not None):
      # Whatever ran on the old display is gone with it.
      self._stop_window_manager(expect_running=False)
      read_fd, write_fd = os.pipe()
      self._xvfb = subprocess.Popen(  # pylint: disable=consider-using-with
          [
              "Xvfb", "-displayfd",
              str(write_fd), "-screen", "0", "1280x1024x24", "-nolisten", "tcp",
              "-noreset"
          ],
          pass_fds=[write_fd],
          stdout=subprocess.DEVNULL,
          stderr=subprocess.DEVNULL)
      os.close(write_fd)
      with os.fdopen(read_fd) as f:
        display = f.readline().strip()
      if not display:
        raise RuntimeError("Xvfb did not start")
      # WebDriverBrowser.__init__ sets self.env.
      # pylint: disable-next=attribute-defined-outside-init
      self.env = dict(self.env, DISPLAY=f":{display}")
      self.logger.info(f"Electron: private Xvfb on DISPLAY=:{display}")
    if self._window_manager and self._use_xvfb:
      # Checked on every start and not only when the Xvfb is new: wptrunner
      # answers an exception from start() by calling it again, and the tests
      # must not run without the window manager on that second call. When it
      # keeps failing, wptrunner gives up on this browser instance ("Max
      # restarts exceeded") and its tests are not run.
      if self._wm is not None and self._wm.poll() is not None:
        self._window_manager_exited("while the tests ran")
      if self._wm is None:
        self._start_window_manager()
    super().start(group_metadata, **kwargs)

  def cleanup(self):
    try:
      super().cleanup()
    finally:
      self._stop_window_manager()
      if self._xvfb is not None and self._xvfb.poll() is None:
        self._xvfb.terminate()
        self._xvfb = None

  def _start_window_manager(self):
    self._wm = subprocess.Popen(  # pylint: disable=consider-using-with
        shlex.split(self._window_manager),
        env=self.env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        encoding="utf-8",
        errors="replace")
    self._wm_output = collections.deque(maxlen=30)
    self._wm_reader = threading.Thread(
        target=_copy_output,
        args=(self._wm.stdout, self._wm_output, self._wm_log,
              f"[{self.env['DISPLAY']} pid {self._wm.pid}] "),
        daemon=True)
    self._wm_reader.start()
    try:
      # It manages windows that are mapped before it is ready too, so
      # this only catches a window manager that cannot start at all.
      self._wm.wait(timeout=0.5)
    except subprocess.TimeoutExpired:
      return
    raise RuntimeError(self._window_manager_exited("at once"))

  def _window_manager_exited(self, when):
    """Makes the exit visible in the log and to whoever started wptrunner,
    which reports nothing but test results by itself."""
    # Programs the window manager started may still hold its output open.
    self._wm_reader.join(timeout=2)
    message = (f"The window manager on DISPLAY={self.env['DISPLAY']} "
               f"({self._window_manager}) exited with "
               f"{self._wm.returncode} {when}. The end of its output:\n" +
               "\n".join(self._wm_output))
    self._wm = None
    self.logger.error(message)
    if self._wm_log:
      with open(f"{self._wm_log}.failed", "a", encoding="utf-8") as f:
        f.write(f"{message}\n\n")
    return message

  def _stop_window_manager(self, expect_running=True):
    if self._wm is None:
      return
    if self._wm.poll() is None:
      self._wm.terminate()
      self._wm.wait()
    elif expect_running:
      self._window_manager_exited("while the tests ran")
    self._wm = None

  def make_command(self):
    cmd = super().make_command()
    if self._explicit_port:
      cmd = [a for a in cmd if a != "--ignore-explicit-port"]
    return cmd


def get_product():
  return Product(
      name="electron",
      browser_classes={None: ElectronBrowser},
      check_args=check_args,
      get_browser_kwargs=browser_kwargs,
      get_executor_kwargs=executor_kwargs,
      env_options=chrome_product.env_options(),
      get_env_extras=env_extras,
      get_timeout_multiplier=get_timeout_multiplier,
      executor_classes={
          "testharness": ChromeDriverTestharnessExecutor,
          "reftest": ChromeDriverRefTestExecutor,
          "print-reftest": ChromeDriverPrintRefTestExecutor,
          "crashtest": ChromeDriverCrashTestExecutor,
          "wdspec": PytestExecutor,
          "test262": ChromeDriverTestharnessExecutor,
      },
      run_info_extras=run_info_extras,
      update_properties=chrome_product.update_properties(),
      add_arguments=add_arguments,
  )
