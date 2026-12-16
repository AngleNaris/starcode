using System;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;

class Program
{
    [STAThread]
    static void Main()
    {
        var editor = new Editor();
        var button = new Button { Content = "Save draft", Width = 150, Height = 40 };
        AutomationProperties.SetAutomationId(button, "save");
        var window = new Window {
            Title = "Starcode UIA sample", Width = 420, Height = 200,
            WindowStartupLocation = WindowStartupLocation.CenterScreen, Content = button
        };
        AutomationProperties.SetAutomationId(window, "dialog");
        window.ContentRendered += (_, _) => Keyboard.Focus(button);
        button.Click += (_, _) => {
            editor.Save();
            if (editor.Saved) button.Content = "Saved";
        };
        new Application().Run(window);
    }
}
