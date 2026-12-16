using Xunit;

public class States
{
    [Fact]
    public void Initial() => Assert.False(new Editor().Saved);

    [Fact]
    public void Save()
    {
        var editor = new Editor();
        editor.Save();
        Assert.True(editor.Saved);
    }
}
