// 假 python.exe 桩：为测试环境提供最小 python/pip 行为（用系统自带的 csc 编译）。
//   --version                 -> Python 3.10.6
//   -c "<含 torch 的代码>"     -> 2.8.0+cu126
//   -m pip freeze             -> 假依赖清单
//   -m pip install -r <file>  -> 桩旁存在 pip_fail_flag 则退出码 1，否则记录 marker 并成功
//   -hang                     -> 挂起不退出（用于「ComfyUI 运行中」检测测试）
using System;
using System.IO;
using System.Threading;

class FakePy
{
    static int Main(string[] args)
    {
        try
        {
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            if (args.Length == 0) return 0;
            string a0 = args[0];

            if (a0 == "--version") { Console.WriteLine("Python 3.10.6"); return 0; }
            if (a0 == "-hang") { Thread.Sleep(Timeout.Infinite); return 0; }
            if (a0 == "-c")
            {
                string code = args.Length > 1 ? args[1] : "";
                if (code.Contains("torch")) Console.WriteLine("2.8.0+cu126");
                return 0;
            }
            if (a0 == "-m" && args.Length >= 2 && args[1] == "pip")
            {
                if (args.Length >= 3 && args[2] == "freeze")
                {
                    Console.WriteLine("torch==2.8.0+cu126");
                    Console.WriteLine("comfyui-fake-pkg==1.0.0");
                    return 0;
                }
                if (args.Length >= 5 && args[2] == "install" && args[3] == "-r")
                {
                    string req = args[4];
                    if (File.Exists(Path.Combine(exeDir, "pip_fail_flag")))
                    {
                        Console.Error.WriteLine("ERROR: Fake pip install failure (test injection)");
                        return 1;
                    }
                    File.AppendAllText(
                        Path.Combine(exeDir, "pip_install_marker.txt"),
                        DateTime.Now.ToString("o") + " | req=" + req + Environment.NewLine);
                    Console.WriteLine("Successfully installed fake-package-1.0.0");
                    return 0;
                }
                return 0;
            }
            return 0;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine(e);
            return 1;
        }
    }
}
