using Xunit;

namespace SVNEX.Core.Tests
{
    public class SmokeTests
    {
        [Fact]
        public void MarkerLoads() => Assert.NotNull(typeof(AssemblyMarker));
    }
}
