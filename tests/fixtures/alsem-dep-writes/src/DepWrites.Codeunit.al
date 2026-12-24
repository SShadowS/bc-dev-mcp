codeunit 50290 "Ws Dep Writes"
{
    Subtype = Test;

    [Test]
    [TransactionModel(TransactionModel::AutoCommit)]
    procedure StoresThroughDependency()
    var
        S: Codeunit "Dep Store";
    begin
        S.Store();
    end;

    [Test]
    [TransactionModel(TransactionModel::AutoCommit)]
    procedure ReadsSecond()
    var
        Second: Record "Dep Second";
    begin
        if Second.FindFirst() then;
    end;
}
