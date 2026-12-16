public class Editor
{
    public bool Saved { get; private set; }
    public void Save() => Saved = true;
}
